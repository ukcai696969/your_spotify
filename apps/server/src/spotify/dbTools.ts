import mongoose from "mongoose";

import {
  addTrackIdsToUser,
  storeInUser,
  storeFirstListenedAtIfLess,
} from "../database";
import { TrackModel, AlbumModel, ArtistModel } from "../database/Models";
import { Album } from "../database/schemas/album";
import { Artist } from "../database/schemas/artist";
import { Infos } from "../database/schemas/info";
import { SpotifyTrack, Track } from "../database/schemas/track";
import { SpotifyAPI } from "../tools/apis/spotifyApi";
import { longWriteDbLock } from "../tools/lock";
import { logger } from "../tools/logger";
import { Metrics } from "../tools/metrics";
import { minOfArray, uniqBy } from "../tools/misc";
import { compact } from "../tools/utils";

export const getTracks = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  const spotifyTracks = compact(await client.getTracks(ids));

  const tracks = spotifyTracks.map<Track>((track) => {
    logger.info(
      `Storing non existing track ${track.name} by ${track.artists[0]?.name}`,
    );
    return {
      ...track,
      album: track.album.id,
      artists: track.artists.map((e) => e.id),
    };
  });
  Metrics.ingestedTracksTotal.inc({ user: userId }, tracks.length);

  return tracks;
};

export const getAlbums = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  const spotifyAlbums = compact(await client.getAlbums(ids));

  const albums: Album[] = spotifyAlbums.map((alb) => {
    logger.info(
      `Storing non existing album ${alb.name} by ${alb.artists[0]?.name}`,
    );

    return { ...alb, artists: alb.artists.map((art) => art.id) };
  });
  Metrics.ingestedAlbumsTotal.inc({ user: userId }, albums.length);

  return albums;
};

export const getArtists = async (userId: string, ids: string[]) => {
  const client = new SpotifyAPI(userId);
  const spotifyArtists = compact(await client.getArtists(ids));

  for (const spotifyArtist of spotifyArtists) {
    logger.info(`Storing non existing artist ${spotifyArtist.name}`);
  }

  Metrics.ingestedArtistsTotal.inc({ user: userId }, spotifyArtists.length);

  return spotifyArtists;
};

const getTracksAndRelatedAlbumArtists = async (
  userId: string,
  ids: string[],
) => {
  const tracks = await getTracks(userId, ids);

  return {
    tracks,
    artists: [...new Set(tracks.flatMap((e) => e.artists)).values()],
    albums: [...new Set(tracks.map((e) => e.album)).values()],
  };
};

export const getTracksAlbumsArtists = async (
  userId: string,
  spotifyTracks: SpotifyTrack[],
) => {
  const ids = [
    ...new Set(spotifyTracks.map((track) => track.id).filter(Boolean)),
  ];
  const storedTracks: Track[] = await TrackModel.find({ id: { $in: ids } });
  const storedTrackIds = new Set(storedTracks.map((stored) => stored.id));
  const missingTrackIds = ids.filter((id) => !storedTrackIds.has(id));

  let tracks: Track[] = [];
  if (missingTrackIds.length > 0) {
    tracks = (await getTracksAndRelatedAlbumArtists(userId, missingTrackIds))
      .tracks;
    // getTracks swallows per-track Spotify errors (404/429/token), so a
    // shortfall here means those plays will be stored without a track
    // document and history queries that $unwind the track will hide them.
    // Say so loudly; the 2h poll overlap retries the fetch next poll.
    const fetchedIds = new Set(tracks.map((track) => track.id));
    const unfetched = missingTrackIds.filter((id) => !fetchedIds.has(id));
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
  ];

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

  const albums =
    missingAlbumIds.length > 0 ? await getAlbums(userId, missingAlbumIds) : [];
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
async function createIgnoringDuplicates<T extends { id: string }>(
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
