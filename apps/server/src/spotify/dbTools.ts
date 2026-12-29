import mongoose from "mongoose";

import {
  addTrackIdsToUser,
  storeInUser,
  storeFirstListenedAtIfLess,
} from "../database";
import { TrackModel, AlbumModel, ArtistModel } from "../database/Models";
import { Album, SpotifyAlbum } from "../database/schemas/album";
import { Artist } from "../database/schemas/artist";
import { Infos } from "../database/schemas/info";
import { SpotifyTrack, Track } from "../database/schemas/track";
import { SpotifyAPI } from "../tools/apis/spotifyApi";
import { longWriteDbLock } from "../tools/lock";
import { logger } from "../tools/logger";
import { Metrics } from "../tools/metrics";
import { minOfArray, uniqBy } from "../tools/misc";
import { compact } from "../tools/utils";

const toTracks = (userId: string, spotifyTracks: SpotifyTrack[]) => {
  const tracks = spotifyTracks.map<Track>((track) => {
    logger.info(
      `Storing non existing track ${track.name} by ${track.artists?.[0]?.name}`,
    );
    if (!track.album?.id || !track.artists?.length) {
      // Only reachable for a fetched track Spotify itself returned
      // incomplete (received payloads are completeness-checked before
      // they get here). Store what we have rather than crash the whole
      // iteration; the missing album/artist backfill paths retry later.
      logger.warn(
        `Track ${track.id} (${track.name}) is missing its album or artists, storing it incomplete for later backfill`,
      );
    }
    return {
      ...track,
      album: track.album?.id ?? "",
      artists: (track.artists ?? []).map((e) => e.id).filter(Boolean),
    };
  });
  Metrics.ingestedTracksTotal.inc({ user: userId }, tracks.length);

  return tracks;
};

const toAlbums = (userId: string, spotifyAlbums: SpotifyAlbum[]) => {
  const albums: Album[] = spotifyAlbums.map((alb) => {
    logger.info(
      `Storing non existing album ${alb.name} by ${alb.artists?.[0]?.name}`,
    );

    return {
      ...alb,
      artists: (alb.artists ?? []).map((art) => art.id).filter(Boolean),
      // The simplified album embedded in a track payload has no
      // copyrights/genres (only the full /albums/{id} object does).
      // Default them to empty arrays so the stored document always
      // matches the Album schema/client type instead of leaving the
      // fields absent. Nothing in the client renders album
      // copyrights/genres, so empty is indistinguishable in the UI.
      copyrights: alb.copyrights ?? [],
      genres: alb.genres ?? [],
      images: alb.images ?? [],
    };
  });
  Metrics.ingestedAlbumsTotal.inc({ user: userId }, albums.length);

  return albums;
};

export const getTracks = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  return toTracks(userId, compact(await client.getTracks(ids)));
};

export const getAlbums = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  return toAlbums(userId, compact(await client.getAlbums(ids)));
};

/**
 * A received track payload (recently-played, search, importer cache) can
 * be stored as-is only if it carries everything the Track document and
 * the album/artist derivation need. Anything less (e.g. an ids-only or
 * truncated payload from some import path) must fall back to fetching
 * /tracks/{id} as before, never be stored partial.
 */
const isCompleteTrack = (track: SpotifyTrack | undefined): boolean =>
  Boolean(
    track?.id &&
    track.name &&
    track.album?.id &&
    typeof track.duration_ms === "number" &&
    track.artists?.length &&
    track.artists.every((artist) => artist?.id),
  );

/**
 * Same for the simplified album embedded in a track: usable as-is when
 * it has the fields the Album document/client rely on (name, artists,
 * images, release date). copyrights/genres are not required — the
 * simplified object never has them and toAlbums defaults them empty.
 */
const isCompleteAlbum = (album: SpotifyAlbum | undefined): boolean =>
  Boolean(
    album?.id &&
    album.name &&
    album.release_date &&
    Array.isArray(album.images) &&
    album.artists?.length &&
    album.artists.every((artist) => artist?.id),
  );

export const getArtists = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  const spotifyArtists = compact(await client.getArtists(ids));

  for (const spotifyArtist of spotifyArtists) {
    logger.info(`Storing non existing artist ${spotifyArtist.name}`);
  }

  Metrics.ingestedArtistsTotal.inc({ user: userId }, spotifyArtists.length);

  return spotifyArtists;
};

// Search and recently-played already return full tracks with their
// album embedded, so store those payloads instead of re-fetching
// /tracks/{id} and /albums/{id} for every new track (upstream PR #649).
// Only artists still need fetching: the simplified artist objects in a
// track payload lack genres/images. Incomplete received payloads fall
// back to fetching exactly as before.
export const getTracksAlbumsArtists = async (
  userId: string,
  spotifyTracks: SpotifyTrack[],
) => {
  // Dedupe by id, preferring a complete payload if the same track
  // arrived more than once in different shapes.
  const receivedById = new Map<string, SpotifyTrack>();
  for (const track of spotifyTracks) {
    if (!track?.id) {
      continue;
    }
    const previous = receivedById.get(track.id);
    if (!previous || (!isCompleteTrack(previous) && isCompleteTrack(track))) {
      receivedById.set(track.id, track);
    }
  }
  const ids = [...receivedById.keys()];
  const storedTracks: Track[] = await TrackModel.find({ id: { $in: ids } });
  const storedTrackIds = new Set(storedTracks.map((stored) => stored.id));
  const missingTracks = ids
    .filter((id) => !storedTrackIds.has(id))
    .map((id) => receivedById.get(id)!);

  const usableTracks = missingTracks.filter(isCompleteTrack);
  const incompleteTrackIds = missingTracks
    .filter((track) => !isCompleteTrack(track))
    .map((track) => track.id);

  let tracks: Track[] = toTracks(userId, usableTracks);
  if (incompleteTrackIds.length > 0) {
    // Received payload was incomplete (e.g. ids only): fetch as before
    // rather than store a partial document.
    logger.warn(
      `Received incomplete payload for ${incompleteTrackIds.length} track(s), fetching them from Spotify instead: ${incompleteTrackIds.join(", ")}`,
    );
    tracks = [...tracks, ...(await getTracks(userId, incompleteTrackIds))];
  }
  if (missingTracks.length > 0) {
    // getTracks swallows per-track Spotify errors (404/429/token), so a
    // shortfall here means those plays will be stored without a track
    // document and history queries that $unwind the track will hide them.
    // Say so loudly; the 2h poll overlap retries the fetch next poll.
    const fetchedIds = new Set(tracks.map((track) => track.id));
    const unfetched = missingTracks
      .map((track) => track.id)
      .filter((id) => !fetchedIds.has(id));
    if (unfetched.length > 0) {
      logger.error(
        `Failed to fetch ${unfetched.length} track(s) from Spotify, plays referencing them may be hidden until a later poll backfills them: ${unfetched.join(", ")}`,
      );
    }
  }

  // Related albums/artists are derived from stored tracks too, not only
  // newly fetched ones. Previously, if an earlier iteration stored the
  // tracks but failed before the albums/artists, every later poll took the
  // "no missing tracks" early return and the album/artist documents were
  // never backfilled.
  const relatedAlbums = [
    ...new Set(
      [...storedTracks, ...tracks].map((track) => track.album).filter(Boolean),
    ),
  ];
  const relatedArtists = [
    ...new Set([...storedTracks, ...tracks].flatMap((track) => track.artists)),
  ].filter(Boolean);

  const storedAlbums: Album[] = await AlbumModel.find({
    id: { $in: relatedAlbums },
  });
  const storedAlbumIds = new Set(storedAlbums.map((alb) => alb.id));
  const missingAlbumIds = relatedAlbums.filter(
    (alb) => !storedAlbumIds.has(alb),
  );

  const storedArtists: Artist[] = await ArtistModel.find({
    id: { $in: relatedArtists },
  });
  const storedArtistIds = new Set(storedArtists.map((art) => art.id));
  const missingArtistIds = relatedArtists.filter(
    (art) => !storedArtistIds.has(art),
  );

  // Albums embedded in the received tracks (including tracks that were
  // already stored, which covers the backfill path) are stored as-is;
  // only missing albums with no complete received payload are fetched.
  const receivedAlbumsById = new Map<string, SpotifyAlbum>();
  for (const track of receivedById.values()) {
    if (track.album?.id && isCompleteAlbum(track.album)) {
      receivedAlbumsById.set(track.album.id, track.album);
    }
  }
  const usableAlbums = missingAlbumIds
    .map((id) => receivedAlbumsById.get(id))
    .filter((alb): alb is SpotifyAlbum => Boolean(alb));
  const albumIdsToFetch = missingAlbumIds.filter(
    (id) => !receivedAlbumsById.has(id),
  );

  let albums: Album[] = toAlbums(userId, usableAlbums);
  if (albumIdsToFetch.length > 0) {
    albums = [...albums, ...(await getAlbums(userId, albumIdsToFetch))];
  }
  if (albums.length < missingAlbumIds.length) {
    logger.error(
      `Failed to fetch ${missingAlbumIds.length - albums.length} album(s) from Spotify; will retry on a later poll`,
    );
  }
  const artists =
    missingArtistIds.length > 0
      ? await getArtists(userId, missingArtistIds)
      : [];
  if (artists.length < missingArtistIds.length) {
    logger.error(
      `Failed to fetch ${missingArtistIds.length - artists.length} artist(s) from Spotify; will retry on a later poll`,
    );
  }

  return { tracks, albums, artists };
};

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: number }).code === 11000;

/**
 * Insert documents one by one, tolerating duplicate-key errors. `id` is
 * unique on tracks/albums/artists, and a document can legitimately already
 * exist by store time (importer or another poll stored it after our
 * missing-check). Model.create(array) would throw on that one duplicate,
 * abort the rest of the batch, and — before the try/finally in
 * storeIterationOfLoop — leak the write lock and stall ingestion forever.
 */
export async function createIgnoringDuplicates<T extends { id: string }>(
  model: { create: (doc: T) => Promise<unknown> },
  docs: T[] | undefined,
  label: string,
) {
  if (!docs || docs.length === 0) {
    return;
  }
  for (const doc of uniqBy(docs, (item) => item.id)) {
    try {
      await model.create(doc);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        logger.debug(`${label} ${doc.id} already stored, skipping`);
        continue;
      }
      throw error;
    }
  }
}

export async function storeTrackAlbumArtist({
  tracks,
  albums,
  artists,
}: {
  tracks?: Track[];
  albums?: Album[];
  artists?: Artist[];
}) {
  await createIgnoringDuplicates(TrackModel, tracks, "Track");
  await createIgnoringDuplicates(AlbumModel, albums, "Album");
  await createIgnoringDuplicates(ArtistModel, artists, "Artist");
}

export async function storeIterationOfLoop(
  userId: string,
  iterationTimestamp: number,
  tracks: Track[],
  albums: Album[],
  artists: Artist[],
  infos: Omit<Infos, "owner">[],
) {
  await longWriteDbLock.lock();
  try {
    await storeTrackAlbumArtist({ tracks, albums, artists });

    await addTrackIdsToUser(userId, infos);

    // Advance the cursor only after the plays are stored. If anything above
    // throws, lastTimestamp stays put and the next poll re-fetches the same
    // window; dedup drops whatever did get stored.
    await storeInUser("_id", new mongoose.Types.ObjectId(userId), {
      lastTimestamp: iterationTimestamp,
    });

    const min = minOfArray(infos, (item) => item.played_at.getTime());

    if (min) {
      const minInfo = infos[min.minIndex]?.played_at;
      if (minInfo) {
        await storeFirstListenedAtIfLess(userId, minInfo);
      }
    }
  } finally {
    // Without this, one failed store leaked the lock: every later
    // storeIterationOfLoop waited on lock() forever and ingestion silently
    // stopped while polling logs carried on.
    longWriteDbLock.unlock();
  }
}
