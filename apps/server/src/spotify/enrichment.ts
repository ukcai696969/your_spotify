import { Types } from "mongoose";

import {
  AlbumModel,
  ArtistModel,
  InfosModel,
  TrackModel,
  UserModel,
} from "../database/Models";
import { Album } from "../database/schemas/album";
import { Artist, SpotifyArtist } from "../database/schemas/artist";
import { SpotifyTrack, Track } from "../database/schemas/track";
import { spotifyHttpClientFactory } from "../tools/apis/queuedHttpClient.providers";
import {
  HttpError,
  QueueDeadlineError,
  RateLimitGateError,
} from "../tools/apis/queueHttpClient";
import {
  SpotifyAPI,
  SpotifyAuthError,
  SpotifyTransientTokenError,
} from "../tools/apis/spotifyApi";
import { logger } from "../tools/logger";
import { uniq, wait } from "../tools/misc";
import { createIgnoringDuplicates } from "./dbTools";
import {
  enrichmentPacer,
  enrichmentPacingConfig,
  EnrichmentPauseReason,
  resolveEnrichmentPause,
} from "./enrichmentPacing";
import {
  CollapsedSyntheticTrack,
  isSpotifyId,
  isSpotifyTrackId,
  isSyntheticAlbumId,
  isSyntheticArtistId,
  isUnknownName,
  SHARED_PLACEHOLDER_ARTIST_NAMES,
  syntheticArtistId,
  UNKNOWN_ALBUM_NAME,
  UNKNOWN_ARTIST_NAME,
  UNKNOWN_TRACK_NAME,
} from "./synthetic";

/**
 * Deferred enrichment for file-first imports.
 *
 * The queue is persisted in Mongo itself: tracks (and real-id artists
 * known only from simplified payloads) carrying `synthetic: true`.
 * It therefore survives restarts with no extra collection, and the
 * import that created them never waited on Spotify.
 *
 * Safety properties (each was a review blocker once):
 * - Merge order: infos are repointed and blacklist entries migrated
 *   BEFORE the track's synthetic flag is cleared, and clearing is the
 *   last write. A crash anywhere before that leaves the track queued,
 *   so the next pass redoes the (idempotent) merge instead of leaving
 *   infos pointing at synthetic docs forever. A periodic reconciliation
 *   sweep additionally repoints any info still referencing synthetic
 *   ids whose track is already enriched.
 * - Synthetic album/artist documents are never deleted by merge. They
 *   are tiny, deleting them races a concurrent import/blacklist, and
 *   keeping them means bookmarked synthetic pages keep working.
 * - Incomplete payloads, unknown tracks and poison ids are stamped
 *   and parked for a long-interval retry, never hot-looped; one bad
 *   track never blocks the rest of its batch.
 * - Work is partitioned per id by owner usability: a batch only
 *   contains ids owned by the chosen candidate (plus genuinely
 *   ownerless ids), scanning past unusable-owner work instead of
 *   head-of-line blocking, so a tokenless fabricated import cannot
 *   burn an admin's quota. Execution re-queries only the authorised
 *   ids. Auth failures cool that user down and re-plan; transient
 *   token-refresh failures back off globally with no cooldown.
 * - All Spotify calls go through the low-priority queue tier (the
 *   poller and user clicks always win), the rate-limit gate is
 *   re-checked at queue execution and before the 401 auth retry
 *   (not just at enqueue), and pacing is small and slow: one tiny
 *   batch (default 5 ids) per pass, minutes apart (default 4min),
 *   under a rolling hourly/daily quota-unit budget, pausing around
 *   user actions. See enrichmentPacing.ts for why (a 100-id batch
 *   quota-locked the app for ~2h on 29 Dec 2026) and the env knobs.
 */

// Tiny batches: a batch call costs ~1 quota unit per id, so batch
// size IS the quota spend per pass. Default 5 (env-capped at 10).
const TRACK_BATCH_SIZE = enrichmentPacingConfig.batchSize;
const ARTIST_BATCH_SIZE = enrichmentPacingConfig.batchSize;
const IDLE_WAIT_MS = 60 * 1000;
// Spacing between productive passes (default 4min): batches are
// minutes apart, never back-to-back. One batch call per pass total —
// artists from a track batch are deferred to artist passes instead
// of firing a second call inline.
const PRODUCTIVE_WAIT_MS = enrichmentPacingConfig.intervalMs;
/** Cap on budget/quiet pause sleeps, so the worker rechecks (and the
 * reconciliation sweep still runs) instead of sleeping up to a day. */
const MAX_PAUSE_WAIT_MS = 15 * 60 * 1000;
/** Extra yield after a rate-limit gate episode, so the poller goes first. */
const POST_GATE_YIELD_MS = 60 * 1000;
const INITIAL_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
/** Tracks/artists Spotify says do not exist are retried after a week. */
const NOT_FOUND_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a user whose token failed auth is skipped as a candidate. */
const USER_COOLDOWN_MS = 30 * 60 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const SWEEP_BATCH_INFOS = 5000;
/** Singleton poison failures (same status) that mean "systemic, abort". */
const MAX_SINGLETON_POISON_FAILURES = 3;
/** Hard cap on poison-bisect sub-calls per batch, whatever happens. */
const MAX_BISECT_CALLS = 40;
/** Failed merge/store attempts before parking for long-interval retry. */
const MAX_ENRICHMENT_ATTEMPTS = 5;
/** Due ids scanned per page when partitioning work by owner. */
const OWNER_SCAN_PAGE_SIZE = 500;
/** Candidate users considered / tried per pass (quota partition). */
const MAX_CANDIDATE_USERS = 50;
const MAX_CANDIDATE_ATTEMPTS = 5;

export interface TrackLinkage {
  albumId: string;
  primaryArtistId: string;
  artistIds: string[];
}

const linkageOf = (track: Track): TrackLinkage => ({
  albumId: track.album,
  primaryArtistId: track.artists[0] ?? "",
  artistIds: track.artists ?? [],
});

const hasCompleteLinkage = (track: Track) =>
  Boolean(track.album && track.artists?.length && track.artists[0]);

/**
 * An enriched (non-synthetic, completely linked) track whose album or
 * artist document is missing (deleted/raced) would repoint plays at
 * documents that do not exist. Recreate placeholders so pages render:
 * a missing real-id artist is recreated synthetic, which queues it
 * for the artist worker; a missing album is recreated as a synthetic
 * placeholder AND its track is re-queued (synthetic: true) so the
 * worker merge upserts the real album. Idempotent.
 */
async function ensureLinkageDocs(tracks: Track[]) {
  const complete = tracks.filter(hasCompleteLinkage);
  if (complete.length === 0) {
    return;
  }
  const albumIds = uniq(complete.map((t) => t.album));
  const artistIds = uniq(complete.flatMap((t) => t.artists ?? []));
  const [albums, artists] = await Promise.all([
    AlbumModel.find({ id: { $in: albumIds } })
      .select("id")
      .lean(),
    ArtistModel.find({ id: { $in: artistIds } })
      .select("id")
      .lean(),
  ]);
  const storedAlbumIds = new Set(albums.map((a) => a.id));
  const storedArtistIds = new Set(artists.map((a) => a.id));
  const missingAlbumTracks = complete.filter(
    (t) => !storedAlbumIds.has(t.album),
  );
  if (missingAlbumTracks.length > 0) {
    logger.warn(
      `[Enrichment] ${missingAlbumTracks.length} enriched track(s) reference missing album document(s); recreating placeholder(s) and re-queueing the track(s) for merge`,
    );
    await createIgnoringDuplicates(
      AlbumModel,
      missingAlbumTracks.map((t) => ({
        album_type: "album",
        artists: t.artists,
        copyrights: [],
        external_urls: {},
        genres: [],
        href: "",
        id: t.album,
        images: [],
        name: UNKNOWN_ALBUM_NAME,
        release_date: "",
        release_date_precision: "",
        type: "album",
        uri: "",
        synthetic: true,
      })),
      "Album",
    );
    await TrackModel.updateMany(
      { id: { $in: missingAlbumTracks.map((t) => t.id) } },
      { $set: { synthetic: true }, $unset: { enrichmentNextRetryAt: 1 } },
    );
  }
  const missingArtistIds = artistIds.filter((id) => !storedArtistIds.has(id));
  if (missingArtistIds.length > 0) {
    logger.warn(
      `[Enrichment] enriched track(s) reference ${missingArtistIds.length} missing artist document(s); recreating placeholder(s) (real ids queue for artist enrichment)`,
    );
    await createIgnoringDuplicates(
      ArtistModel,
      missingArtistIds.map((id) => ({
        external_urls: {},
        genres: [],
        href: "",
        id,
        images: [],
        name: UNKNOWN_ARTIST_NAME,
        type: "artist",
        uri: "",
        synthetic: true,
      })),
      "Artist",
    );
  }
}

const SYNTHETIC_REF = /^import1-/;

/** Infos still pointing at synthetic album/artist placeholders. */
const syntheticInfoRefFilter = {
  $or: [
    { albumId: { $regex: SYNTHETIC_REF } },
    { primaryArtistId: { $regex: SYNTHETIC_REF } },
    { artistIds: { $regex: SYNTHETIC_REF } },
  ],
};

/**
 * Repoint infos of one track at a linkage. With `onlyStaleRefs`, only
 * infos whose album/artist refs are synthetic or empty are touched, so
 * plays already linked to real docs are never downgraded to synthetic
 * ones (legacy-track repair / unknown-name upgrade). Without it every
 * info of the track is repointed (merge: the real linkage wins).
 */
async function repointInfos(
  trackId: string,
  linkage: TrackLinkage,
  onlyStaleRefs: boolean,
) {
  const staleFilter = {
    $or: [
      { albumId: { $regex: SYNTHETIC_REF } },
      { primaryArtistId: { $regex: SYNTHETIC_REF } },
      { artistIds: { $regex: SYNTHETIC_REF } },
      { albumId: { $in: ["", null] } },
      { primaryArtistId: { $in: ["", null] } },
    ],
  };
  await InfosModel.updateMany(
    { id: trackId, ...(onlyStaleRefs ? staleFilter : {}) },
    {
      $set: {
        albumId: linkage.albumId,
        primaryArtistId: linkage.primaryArtistId,
        artistIds: linkage.artistIds,
      },
    },
  );
}

/** Flag one owner's infos of a track as blacklisted by artist. */
async function flagInfosBlacklisted(ownerId: Types.ObjectId, trackId: string) {
  await InfosModel.updateMany(
    { owner: ownerId, id: trackId },
    { $addToSet: { blacklistedBy: "artist" } },
  );
}

/**
 * Flag infos of a track for every owner who blacklists its (real)
 * primary artist. Runs at merge and in the sweep, so plays imported
 * before the artist was blacklisted — or while the linkage was still
 * synthetic — end up flagged exactly like poller-ingested plays.
 */
async function flagInfosForBlacklistedPrimary(
  trackId: string,
  primaryArtistId: string,
) {
  const users = await UserModel.find({
    "settings.blacklistedArtists": primaryArtistId,
  })
    .select("_id")
    .lean();
  for (const user of users) {
    await flagInfosBlacklisted(user._id, trackId);
  }
}

/**
 * Store a batch of synthetic tracks from an import, respecting what is
 * already in the DB:
 * - an existing enriched (non-synthetic, completely linked) track wins
 *   outright: plays link to its real album/artists;
 * - an existing synthetic track keeps its canonical linkage (first
 *   import wins), except that "Unknown …" placeholder names/linkage
 *   are upgraded when this batch carries real names for the same track;
 * - a legacy track with incomplete linkage (artists: [] / album: "",
 *   from an old partial store) falls back to the synthetic linkage,
 *   gets its synthetic docs created and is re-queued (synthetic: true)
 *   — its plays are never dropped as duplicates or left unlinked;
 * - a new track gets its synthetic track/album/artist documents.
 * Returns the linkage each track's plays must be stored with. Every
 * returned linkage has a primary artist: plays are never dropped for
 * lack of linkage.
 */
export async function ensureSyntheticTracks(
  collapsed: Map<string, CollapsedSyntheticTrack>,
): Promise<Map<string, TrackLinkage>> {
  const linkage = new Map<string, TrackLinkage>();
  if (collapsed.size === 0) {
    return linkage;
  }
  const ids = [...collapsed.keys()];
  const existing = (await TrackModel.find({ id: { $in: ids } })
    .select("id name album artists duration_ms synthetic")
    .lean()) as unknown as Track[];
  const existingById = new Map(existing.map((track) => [track.id, track]));

  // Names of the synthetic album/artist docs existing linkage points
  // at, to spot "Unknown …" placeholders this batch can upgrade.
  const referencedAlbumIds = uniq(
    existing.map((t) => t.album).filter(isSyntheticAlbumId),
  );
  const referencedArtistIds = uniq(
    existing.flatMap((t) => t.artists ?? []).filter(isSyntheticArtistId),
  );
  const [referencedAlbums, referencedArtists] = await Promise.all([
    referencedAlbumIds.length
      ? AlbumModel.find({ id: { $in: referencedAlbumIds } })
          .select("id name")
          .lean()
      : [],
    referencedArtistIds.length
      ? ArtistModel.find({ id: { $in: referencedArtistIds } })
          .select("id name")
          .lean()
      : [],
  ]);
  const albumNameById = new Map(referencedAlbums.map((a) => [a.id, a.name]));
  const artistNameById = new Map(referencedArtists.map((a) => [a.id, a.name]));

  const tracksToCreate: Track[] = [];
  const albumsToCreate = new Map<string, Album>();
  const artistsToCreate = new Map<string, Artist>();
  // Track repairs/upgrades applied after the synthetic docs exist.
  const enrichedTracks: Track[] = [];
  const trackRepairs: {
    trackId: string;
    linkage: TrackLinkage;
    name?: string;
    requeue: boolean;
    maxMsPlayed: number;
  }[] = [];
  const racedCheckIds: string[] = [];

  for (const [trackId, entry] of collapsed) {
    const stored = existingById.get(trackId);
    if (!stored) {
      linkage.set(trackId, linkageOf(entry.track));
      tracksToCreate.push(entry.track);
      albumsToCreate.set(entry.album.id, entry.album);
      artistsToCreate.set(entry.artist.id, entry.artist);
      racedCheckIds.push(trackId);
      continue;
    }

    if (!stored.synthetic && hasCompleteLinkage(stored)) {
      enrichedTracks.push(stored);
      linkage.set(trackId, linkageOf(stored));
      // A real track stored with a placeholder name still gets the
      // file's real name; linkage and metadata are otherwise untouched.
      if (
        isUnknownName(stored.name, UNKNOWN_TRACK_NAME) &&
        !isUnknownName(entry.track.name, UNKNOWN_TRACK_NAME)
      ) {
        await TrackModel.updateOne(
          { id: trackId, name: stored.name },
          { $set: { name: entry.track.name } },
        );
      }
      continue;
    }

    if (stored.synthetic && hasCompleteLinkage(stored)) {
      const storedArtistUnknown = isUnknownName(
        artistNameById.get(stored.artists[0]!),
        UNKNOWN_ARTIST_NAME,
      );
      const storedAlbumUnknown = isUnknownName(
        albumNameById.get(stored.album),
        UNKNOWN_ALBUM_NAME,
      );
      const entryArtistKnown = !isUnknownName(
        entry.artist.name,
        UNKNOWN_ARTIST_NAME,
      );
      const entryAlbumKnown = !isUnknownName(
        entry.album.name,
        UNKNOWN_ALBUM_NAME,
      );
      if (
        (storedArtistUnknown && entryArtistKnown) ||
        (storedAlbumUnknown && entryAlbumKnown)
      ) {
        // Per-field merge, never a wholesale swap: upgrading the
        // unknown side must not downgrade the known side (stored
        // artist known + album unknown, batch artist unknown + album
        // known would otherwise lose the known artist). Each side
        // moves only from Unknown to a real name.
        const upgraded: TrackLinkage = {
          albumId:
            storedAlbumUnknown && entryAlbumKnown
              ? entry.album.id
              : stored.album,
          primaryArtistId:
            storedArtistUnknown && entryArtistKnown
              ? entry.artist.id
              : stored.artists[0]!,
          artistIds:
            storedArtistUnknown && entryArtistKnown
              ? [entry.artist.id]
              : stored.artists,
        };
        linkage.set(trackId, upgraded);
        if (upgraded.albumId === entry.album.id) {
          albumsToCreate.set(entry.album.id, {
            ...entry.album,
            artists: upgraded.artistIds,
          });
        }
        if (upgraded.primaryArtistId === entry.artist.id) {
          artistsToCreate.set(entry.artist.id, entry.artist);
        }
        trackRepairs.push({
          trackId,
          linkage: upgraded,
          name: isUnknownName(entry.track.name, UNKNOWN_TRACK_NAME)
            ? undefined
            : entry.track.name,
          requeue: false,
          maxMsPlayed: entry.maxMsPlayed,
        });
      } else {
        linkage.set(trackId, linkageOf(stored));
        if (
          isUnknownName(stored.name, UNKNOWN_TRACK_NAME) &&
          !isUnknownName(entry.track.name, UNKNOWN_TRACK_NAME)
        ) {
          await TrackModel.updateOne(
            { id: trackId, synthetic: true, name: stored.name },
            { $set: { name: entry.track.name } },
          );
        }
      }
      if (entry.maxMsPlayed > (stored.duration_ms ?? 0)) {
        await TrackModel.updateOne(
          { id: trackId, synthetic: true },
          { $max: { duration_ms: entry.maxMsPlayed } },
        );
      }
      continue;
    }

    // Legacy incomplete track (or synthetic with broken linkage):
    // synthetic linkage fallback + re-queue. Plays link to the
    // synthetic docs now and enrichment fills in the real metadata.
    logger.warn(
      `[Enrichment] track ${trackId} exists with incomplete linkage (album=${stored.album || "empty"}, artists=${stored.artists?.length ?? 0}, synthetic=${Boolean(stored.synthetic)}); falling back to synthetic linkage and re-queueing for enrichment`,
    );
    const fallback = linkageOf(entry.track);
    linkage.set(trackId, fallback);
    albumsToCreate.set(entry.album.id, entry.album);
    artistsToCreate.set(entry.artist.id, entry.artist);
    trackRepairs.push({
      trackId,
      linkage: fallback,
      name:
        isUnknownName(stored.name, UNKNOWN_TRACK_NAME) &&
        !isUnknownName(entry.track.name, UNKNOWN_TRACK_NAME)
          ? entry.track.name
          : undefined,
      requeue: true,
      maxMsPlayed: entry.maxMsPlayed,
    });
    racedCheckIds.push(trackId);
  }

  // Synthetic album/artist docs referenced by the final linkage must
  // exist, including when an earlier import chose different synthetic
  // ids for the same track (name variants) or a doc was lost.
  const wantedAlbumIds = uniq(
    [...linkage.values()].map((l) => l.albumId).filter(isSyntheticAlbumId),
  );
  const wantedArtistIds = uniq(
    [...linkage.values()]
      .flatMap((l) => l.artistIds)
      .filter(isSyntheticArtistId),
  );
  const [storedAlbums, storedArtists] = await Promise.all([
    wantedAlbumIds.length
      ? AlbumModel.find({ id: { $in: wantedAlbumIds } })
          .select("id name")
          .lean()
      : [],
    wantedArtistIds.length
      ? ArtistModel.find({ id: { $in: wantedArtistIds } })
          .select("id name")
          .lean()
      : [],
  ]);
  const storedAlbumById = new Map(storedAlbums.map((a) => [a.id, a]));
  const storedArtistById = new Map(storedArtists.map((a) => [a.id, a]));
  for (const [trackId, entry] of collapsed) {
    const link = linkage.get(trackId)!;
    if (isSyntheticAlbumId(link.albumId) && !albumsToCreate.has(link.albumId)) {
      const storedAlbum = storedAlbumById.get(link.albumId);
      if (!storedAlbum) {
        albumsToCreate.set(link.albumId, {
          ...entry.album,
          id: link.albumId,
          artists: link.artistIds,
          // Only claim this batch's album name if it is the same
          // synthetic album; a different linkage id means a name
          // variant we do not know, so stay honestly unknown.
          name:
            link.albumId === entry.album.id
              ? entry.album.name
              : UNKNOWN_ALBUM_NAME,
        });
      } else if (
        isUnknownName(storedAlbum.name, UNKNOWN_ALBUM_NAME) &&
        link.albumId === entry.album.id &&
        !isUnknownName(entry.album.name, UNKNOWN_ALBUM_NAME)
      ) {
        await AlbumModel.updateOne(
          { id: link.albumId, name: storedAlbum.name },
          { $set: { name: entry.album.name } },
        );
      }
    }
    for (const artistId of link.artistIds) {
      if (!isSyntheticArtistId(artistId) || artistsToCreate.has(artistId)) {
        continue;
      }
      const storedArtist = storedArtistById.get(artistId);
      if (!storedArtist) {
        artistsToCreate.set(artistId, {
          ...entry.artist,
          id: artistId,
          name:
            artistId === entry.artist.id
              ? entry.artist.name
              : UNKNOWN_ARTIST_NAME,
        });
      } else if (
        isUnknownName(storedArtist.name, UNKNOWN_ARTIST_NAME) &&
        artistId === entry.artist.id &&
        !isUnknownName(entry.artist.name, UNKNOWN_ARTIST_NAME)
      ) {
        await ArtistModel.updateOne(
          { id: artistId, name: storedArtist.name },
          { $set: { name: entry.artist.name } },
        );
      }
    }
  }

  await createIgnoringDuplicates(
    ArtistModel,
    [...artistsToCreate.values()],
    "Artist",
  );
  await createIgnoringDuplicates(
    AlbumModel,
    [...albumsToCreate.values()],
    "Album",
  );

  // Repairs/upgrades after their synthetic docs exist. The filter
  // refuses to clobber a track that was enriched concurrently: a
  // completed real linkage matches none of these conditions.
  for (const repair of trackRepairs) {
    const updated = await TrackModel.updateOne(
      {
        id: repair.trackId,
        $or: [
          { synthetic: true },
          { album: { $in: ["", null] } },
          { album: { $exists: false } },
          { artists: { $size: 0 } },
          { artists: { $exists: false } },
        ],
      },
      {
        $set: {
          album: repair.linkage.albumId,
          artists: repair.linkage.artistIds,
          synthetic: true,
          ...(repair.name ? { name: repair.name } : {}),
        },
        ...(repair.requeue ? { $unset: { enrichmentNextRetryAt: 1 } } : {}),
        $max: { duration_ms: repair.maxMsPlayed },
      },
    );
    if (updated.matchedCount > 0) {
      await repointInfos(repair.trackId, repair.linkage, true);
    }
  }

  await createIgnoringDuplicates(TrackModel, tracksToCreate, "Track");

  // A track created/repaired concurrently (poller/worker/another
  // import) with a complete real linkage wins over the synthetic
  // linkage computed here. An incomplete raced track keeps the
  // synthetic linkage so its plays are stored, never dropped.
  if (racedCheckIds.length > 0) {
    const raced = (await TrackModel.find({ id: { $in: racedCheckIds } })
      .select("id album artists synthetic")
      .lean()) as unknown as Track[];
    for (const track of raced) {
      if (!track.synthetic && hasCompleteLinkage(track)) {
        linkage.set(track.id, linkageOf(track));
        enrichedTracks.push(track);
      }
    }
  }
  // Enriched linkage must point at documents that exist.
  await ensureLinkageDocs(enrichedTracks);
  return linkage;
}

/**
 * After storing imported plays, point any of them whose track was
 * enriched concurrently (worker/poller merge landed between our
 * linkage check and the info insert) at the real album/artists.
 * Together with the merge's own updateMany this closes the race in
 * both orders; infos' durationMs is never touched. The importer calls
 * this unconditionally for every batch — including all-duplicate
 * resume batches — with all plays' track ids, so pre-existing infos
 * are repaired too.
 */
export async function reconcileInfosWithEnrichedTracks(
  ownerId: string,
  trackIds: string[],
) {
  const ids = uniq(trackIds);
  if (ids.length === 0) {
    return;
  }
  const enriched = (await TrackModel.find({
    id: { $in: ids },
    synthetic: { $ne: true },
  })
    .select("id album artists")
    .lean()) as unknown as Track[];
  const complete = enriched.filter(hasCompleteLinkage);
  if (complete.length === 0) {
    return;
  }
  await ensureLinkageDocs(complete);
  const owner = await UserModel.findById(ownerId)
    .select("settings.blacklistedArtists")
    .lean();
  const blacklisted = new Set(owner?.settings?.blacklistedArtists ?? []);
  for (const track of complete) {
    const link = linkageOf(track);
    await InfosModel.updateMany(
      {
        owner: new Types.ObjectId(ownerId),
        id: track.id,
        $or: [
          { albumId: { $ne: link.albumId } },
          { primaryArtistId: { $ne: link.primaryArtistId } },
          { albumId: { $regex: SYNTHETIC_REF } },
          { primaryArtistId: { $regex: SYNTHETIC_REF } },
          { artistIds: { $regex: SYNTHETIC_REF } },
        ],
      },
      {
        $set: {
          albumId: link.albumId,
          primaryArtistId: link.primaryArtistId,
          artistIds: link.artistIds,
        },
      },
    );
    if (blacklisted.has(link.primaryArtistId)) {
      await flagInfosBlacklisted(new Types.ObjectId(ownerId), track.id);
    }
  }
}

let sweepCursor: Types.ObjectId | null = null;
let lastSweepAt = 0;

/**
 * Reconciliation sweep: infos still referencing synthetic album/artist
 * ids whose track is already enriched get repointed at the real
 * linkage (and blacklist-flagged). This repairs any merge/import race
 * or crash that the merge's own ordering did not already cover.
 * Cursor-rotated in bounded batches so a large backlog of
 * still-synthetic infos cannot starve later ones, and so each sweep
 * is a bounded amount of DB work. Runs at worker start and then
 * periodically (see maybeSweep).
 */
export async function reconcileSyntheticInfos(): Promise<number> {
  const query: Record<string, unknown> = { ...syntheticInfoRefFilter };
  if (sweepCursor) {
    query._id = { $gt: sweepCursor };
  }
  const infos = await InfosModel.find(query)
    .select("_id id")
    .sort({ _id: 1 })
    .limit(SWEEP_BATCH_INFOS)
    .lean();
  if (infos.length === 0) {
    sweepCursor = null;
    return 0;
  }
  sweepCursor =
    infos.length < SWEEP_BATCH_INFOS
      ? null
      : (infos[infos.length - 1]!._id as Types.ObjectId);
  const trackIds = uniq(infos.map((info) => info.id));
  const enriched = (await TrackModel.find({
    id: { $in: trackIds },
    synthetic: { $ne: true },
  })
    .select("id album artists")
    .lean()) as unknown as Track[];
  const complete = enriched.filter(hasCompleteLinkage);
  await ensureLinkageDocs(complete);
  let repointed = 0;
  for (const track of complete) {
    const link = linkageOf(track);
    const result = await InfosModel.updateMany(
      { id: track.id, ...syntheticInfoRefFilter },
      {
        $set: {
          albumId: link.albumId,
          primaryArtistId: link.primaryArtistId,
          artistIds: link.artistIds,
        },
      },
    );
    repointed += result.modifiedCount;
    // Flag unconditionally, not only when this sweep repointed: an
    // artist blacklisted while the linkage was synthetic (or a flag
    // missed by an earlier merge) leaves already-real infos
    // unflagged, and modifiedCount would be 0 for them forever.
    await flagInfosForBlacklistedPrimary(track.id, link.primaryArtistId);
  }
  if (repointed > 0) {
    logger.info(
      `[Enrichment] reconciliation sweep repointed ${repointed} info(s) from synthetic to real album/artists`,
    );
  }
  return repointed;
}

async function maybeSweep() {
  if (Date.now() - lastSweepAt < SWEEP_INTERVAL_MS) {
    return;
  }
  lastSweepAt = Date.now();
  try {
    await reconcileSyntheticInfos();
  } catch (error) {
    logger.error("[Enrichment] reconciliation sweep failed", error);
  }
  try {
    await sweepSyntheticBlacklistEntries();
  } catch (error) {
    logger.error("[Enrichment] synthetic-blacklist sweep failed", error);
  }
}

const isCompletePayload = (track: SpotifyTrack | null | undefined) =>
  Boolean(
    track?.id &&
    track.name?.trim() &&
    track.album?.id &&
    isSpotifyId(track.album.id) &&
    track.artists?.length &&
    track.artists.every((artist) => artist?.id && isSpotifyId(artist.id)),
  );

const isNonEmptyValue = (value: unknown): boolean => {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return true;
};

/**
 * Build an upsert that only $sets fields the payload actually carries
 * (non-empty) and $setOnInsert's the rest. A simplified payload must
 * never clobber an already-enriched document's images/genres/etc with
 * empty placeholders; a fresh insert still gets every field.
 */
function buildUpsert(
  fields: [string, unknown, unknown][],
): Record<string, Record<string, unknown>> {
  const $set: Record<string, unknown> = {};
  const $setOnInsert: Record<string, unknown> = {};
  for (const [key, value, fallback] of fields) {
    if (isNonEmptyValue(value)) {
      $set[key] = value;
    } else {
      $setOnInsert[key] = fallback;
    }
  }
  // Omit empty operators entirely: Mongo rejects an update whose
  // $set (or $setOnInsert) is {} — a fully-empty payload (every field
  // a placeholder) or a fully-populated one must not turn the merge
  // into a deterministic failure that retries forever.
  const upsert: Record<string, Record<string, unknown>> = {};
  if (Object.keys($set).length > 0) {
    upsert.$set = $set;
  }
  if (Object.keys($setOnInsert).length > 0) {
    upsert.$setOnInsert = $setOnInsert;
  }
  return upsert;
}

const SHARED_PLACEHOLDER_ARTIST_IDS = new Set(
  [...SHARED_PLACEHOLDER_ARTIST_NAMES].map((name) => syntheticArtistId(name)),
);

/**
 * Migrate blacklist entries that referenced a synthetic artist onto
 * the real primary artist, flagging the affected infos either way.
 * - Shared placeholders ("Various Artists", "Unknown artist") are
 *   never migrated onto whichever real artist enriched first, and
 *   their entry is kept: it still describes future synthetic plays.
 *   Already-flagged infos of this track stay flagged.
 * - Otherwise the real artist is added, and the synthetic entry is
 *   removed (single atomic pipeline swap) only when no other
 *   synthetic track still references it — while some do, both entries
 *   stay so those tracks and future imports remain blacklisted. The
 *   synthetic artist document itself is never deleted.
 */
async function migrateBlacklist(
  oldArtistIds: string[],
  primaryArtistId: string,
  trackId: string,
) {
  for (const oldArtistId of uniq(oldArtistIds.filter(isSyntheticArtistId))) {
    const users = await UserModel.find({
      "settings.blacklistedArtists": oldArtistId,
    })
      .select("_id")
      .lean();
    if (users.length === 0) {
      continue;
    }
    for (const user of users) {
      await flagInfosBlacklisted(user._id, trackId);
    }
    if (SHARED_PLACEHOLDER_ARTIST_IDS.has(oldArtistId)) {
      logger.debug(
        `[Enrichment] keeping shared-placeholder blacklist entry ${oldArtistId}; not migrating it onto ${primaryArtistId}`,
      );
      continue;
    }
    const otherSyntheticRefs = await TrackModel.countDocuments({
      artists: oldArtistId,
      synthetic: true,
      id: { $ne: trackId },
    });
    for (const user of users) {
      if (otherSyntheticRefs > 0) {
        await UserModel.updateOne(
          { _id: user._id },
          { $addToSet: { "settings.blacklistedArtists": primaryArtistId } },
        );
      } else {
        // Atomic swap in one pipeline update: no window where the
        // artist is blacklisted under neither id.
        await UserModel.updateOne({ _id: user._id }, [
          {
            $set: {
              "settings.blacklistedArtists": {
                $setUnion: [
                  {
                    $setDifference: [
                      { $ifNull: ["$settings.blacklistedArtists", []] },
                      [oldArtistId],
                    ],
                  },
                  [primaryArtistId],
                ],
              },
            },
          },
        ] as never);
      }
    }
  }
}

/**
 * Sweep synthetic blacklist entries that no synthetic track references
 * any more. Merge migrates/removes entries for the tracks it touches,
 * but entries can still leak: a user blacklists a synthetic artist
 * after its tracks enriched, an unknown-name upgrade moves linkage to
 * a different synthetic artist, or a track is deleted. A leaked entry
 * resurrects the blacklist on the next import of that name even after
 * the user unblacklisted the real artist. Shared placeholders are
 * kept (they describe future synthetic plays by design). Bounded per
 * sweep; runs with the reconciliation sweep.
 */
async function sweepSyntheticBlacklistEntries(): Promise<number> {
  const users = await UserModel.find({
    "settings.blacklistedArtists": { $regex: /^import1-artist-/ },
  })
    .select("_id settings.blacklistedArtists")
    .lean();
  const syntheticIds = uniq(
    users.flatMap((user) => user.settings?.blacklistedArtists ?? []),
  )
    .filter(
      (id) => isSyntheticArtistId(id) && !SHARED_PLACEHOLDER_ARTIST_IDS.has(id),
    )
    .slice(0, 500);
  let removed = 0;
  for (const syntheticId of syntheticIds) {
    const refs = await TrackModel.countDocuments({
      artists: syntheticId,
      synthetic: true,
    });
    if (refs > 0) {
      continue;
    }
    const result = await UserModel.updateMany(
      { "settings.blacklistedArtists": syntheticId },
      { $pull: { "settings.blacklistedArtists": syntheticId } },
    );
    if (result.modifiedCount > 0) {
      removed += result.modifiedCount;
      logger.info(
        `[Enrichment] swept leaked synthetic blacklist entry ${syntheticId} from ${result.modifiedCount} user(s); no synthetic track references it`,
      );
    }
  }
  return removed;
}

export interface MergeResult {
  merged: boolean;
  /** Payload was incomplete (empty name/artists, missing album): park it. */
  incomplete?: boolean;
  /** Real artist ids still needing a full-artist fetch (images/genres). */
  artistIdsNeedingEnrichment: string[];
}

/**
 * Merge real Spotify metadata into a synthetic (or legacy-incomplete)
 * track, in place. Order matters and is crash-safe:
 *   1. upsert the real album and (simplified) artists;
 *   2. repoint every info of the track at the real album/artists;
 *   3. flag blacklist infos and migrate blacklist entries;
 *   4. LAST, update the track document itself and clear `synthetic`.
 * A crash before step 4 leaves the track queued and the next pass
 * redoes steps 1–3 idempotently; a crash after it leaves everything
 * consistent. Synthetic album/artist documents are deliberately not
 * deleted (tiny, race-prone to delete, bookmarked pages keep working).
 * No infos are created or duplicated, and infos' durationMs (the
 * file's ms_played) is kept.
 *
 * `requestedId` is the id that was asked for when it differs from the
 * payload id (Spotify track relinking): the metadata is merged under
 * the requested id, which is the id plays and the track document
 * already carry, keeping requested-id uri/href/external link.
 *
 * Simplified artists from the track payload have no images/genres, so
 * newly inserted ones are marked synthetic (real id) and returned for
 * the artists batch; an already-enriched artist is never overwritten
 * with the simplified shape.
 */
export async function mergeEnrichedTrack(
  spotifyTrack: SpotifyTrack,
  requestedId?: string,
): Promise<MergeResult> {
  const none: MergeResult = { merged: false, artistIdsNeedingEnrichment: [] };
  if (!isCompletePayload(spotifyTrack)) {
    return { ...none, incomplete: true };
  }
  const trackId = requestedId ?? spotifyTrack.id;
  if (trackId !== spotifyTrack.id) {
    logger.info(
      `[Enrichment] Spotify relinked track ${trackId} to ${spotifyTrack.id}; merging its metadata under the requested id`,
    );
  }
  const existing = (await TrackModel.findOne({ id: trackId })
    .select("id album artists duration_ms synthetic")
    .lean()) as unknown as Track | null;
  if (!existing) {
    // DB-first: unknown track, nothing to merge into.
    return none;
  }
  if (!existing.synthetic && hasCompleteLinkage(existing)) {
    // Already enriched; sweep/importer reconcile own any stale infos.
    // But if the album document is missing, fall through and merge
    // this payload anyway: the upserts below recreate the real album
    // (step 4 simply matches nothing). Missing artist documents are
    // recreated as synthetic placeholders and queued.
    const [albumDoc, artistDocs] = await Promise.all([
      AlbumModel.findOne({ id: existing.album }).select("id").lean(),
      ArtistModel.find({ id: { $in: existing.artists } })
        .select("id")
        .lean(),
    ]);
    if (albumDoc) {
      const storedArtistIds = new Set(artistDocs.map((a) => a.id));
      const missingArtistIds = existing.artists.filter(
        (id) => !storedArtistIds.has(id),
      );
      if (missingArtistIds.length > 0) {
        await ensureLinkageDocs([existing]);
      }
      return {
        merged: false,
        artistIdsNeedingEnrichment: missingArtistIds.filter(
          (id) => !isSyntheticArtistId(id),
        ),
      };
    }
    logger.warn(
      `[Enrichment] enriched track ${trackId} references missing album ${existing.album}; re-queueing and merging payload to recreate it`,
    );
    // Placeholder + synthetic:true, so step 4 below matches and the
    // track ends up pointing at the payload's real album.
    await ensureLinkageDocs([existing]);
  }
  const oldArtistIds = existing.artists ?? [];
  const realArtistIds = spotifyTrack.artists.map((artist) => artist.id);
  const primaryArtistId = realArtistIds[0]!;
  const album = spotifyTrack.album;
  const albumArtistIds = (album.artists ?? [])
    .map((artist) => artist.id)
    .filter((id) => id && isSpotifyId(id));

  const albumUpsert = buildUpsert([
    ["album_type", album.album_type, "album"],
    ["artists", albumArtistIds, realArtistIds],
    ["copyrights", album.copyrights, []],
    ["external_urls", album.external_urls, {}],
    ["genres", album.genres, []],
    ["href", album.href, ""],
    ["images", album.images, []],
    ["name", album.name, UNKNOWN_ALBUM_NAME],
    ["release_date", album.release_date, ""],
    ["release_date_precision", album.release_date_precision, ""],
    ["type", album.type, "album"],
    ["uri", album.uri, ""],
  ]);
  (albumUpsert.$setOnInsert ??= {}).id = album.id;
  await AlbumModel.updateOne(
    { id: album.id },
    { ...albumUpsert, $unset: { synthetic: 1 } },
    { upsert: true },
  );

  const storedArtists = (await ArtistModel.find({ id: { $in: realArtistIds } })
    .select("id name synthetic")
    .lean()) as unknown as Artist[];
  const storedById = new Map(storedArtists.map((a) => [a.id, a]));
  const artistIdsNeedingEnrichment: string[] = [];
  const artistsToCreate: Artist[] = [];
  for (const artist of spotifyTrack.artists) {
    const stored = storedById.get(artist.id);
    if (!stored) {
      artistsToCreate.push({
        external_urls: artist.external_urls ?? {},
        genres: [],
        href: artist.href ?? "",
        id: artist.id,
        images: [],
        name: artist.name?.trim() ? artist.name : UNKNOWN_ARTIST_NAME,
        type: artist.type ?? "artist",
        uri: artist.uri ?? "",
        synthetic: true,
      });
      artistIdsNeedingEnrichment.push(artist.id);
    } else if (stored.synthetic) {
      artistIdsNeedingEnrichment.push(artist.id);
      if (
        isUnknownName(stored.name, UNKNOWN_ARTIST_NAME) &&
        artist.name?.trim()
      ) {
        await ArtistModel.updateOne(
          { id: artist.id, synthetic: true, name: stored.name },
          { $set: { name: artist.name } },
        );
      }
    }
  }
  await createIgnoringDuplicates(ArtistModel, artistsToCreate, "Artist");

  // Steps 2–3 before clearing synthetic (see header): repoint infos,
  // flag/migrate blacklist. All idempotent on retry.
  const realLinkage: TrackLinkage = {
    albumId: album.id,
    primaryArtistId,
    artistIds: realArtistIds,
  };
  await repointInfos(trackId, realLinkage, false);
  await flagInfosForBlacklistedPrimary(trackId, primaryArtistId);
  await migrateBlacklist(oldArtistIds, primaryArtistId, trackId);

  // Step 4, last: the track document itself. The filter refuses to
  // overwrite a track a concurrent merge already completed.
  const updated = await TrackModel.updateOne(
    {
      id: trackId,
      $or: [
        { synthetic: true },
        { album: { $in: ["", null] } },
        { album: { $exists: false } },
        { artists: { $size: 0 } },
        { artists: { $exists: false } },
      ],
    },
    {
      $set: {
        album: album.id,
        artists: realArtistIds,
        disc_number: spotifyTrack.disc_number ?? 0,
        duration_ms:
          spotifyTrack.duration_ms && spotifyTrack.duration_ms > 0
            ? spotifyTrack.duration_ms
            : (existing.duration_ms ?? 0),
        explicit: spotifyTrack.explicit ?? false,
        external_urls:
          trackId !== spotifyTrack.id ||
          !isNonEmptyValue(spotifyTrack.external_urls)
            ? { spotify: `https://open.spotify.com/track/${trackId}` }
            : spotifyTrack.external_urls,
        href:
          trackId !== spotifyTrack.id
            ? `https://api.spotify.com/v1/tracks/${trackId}`
            : spotifyTrack.href ||
              `https://api.spotify.com/v1/tracks/${trackId}`,
        is_local: spotifyTrack.is_local ?? false,
        name: spotifyTrack.name,
        preview_url: spotifyTrack.preview_url ?? "",
        track_number: spotifyTrack.track_number ?? 0,
        type: spotifyTrack.type ?? "track",
        uri: `spotify:track:${trackId}`,
      },
      $unset: {
        synthetic: 1,
        enrichmentAttemptedAt: 1,
        enrichmentNextRetryAt: 1,
        enrichmentAttempts: 1,
      },
    },
  );
  // Re-check blacklist migration AFTER clearing synthetic (or after
  // a concurrent merge cleared it): the pre-clear pass counted other
  // synthetic refs excluding this track, but a synthetic entry added
  // during the merge, or a reference that vanished meanwhile, is only
  // visible now. Idempotent: swaps the synthetic entry onto the real
  // artist when no synthetic track references it any more, keeps
  // both while some still do.
  await migrateBlacklist(oldArtistIds, primaryArtistId, trackId);
  if (updated.matchedCount === 0) {
    // Enriched concurrently; infos/blacklist above were idempotent.
    return { merged: false, artistIdsNeedingEnrichment };
  }

  logger.info(
    `[Enrichment] enriched ${spotifyTrack.name} - ${spotifyTrack.artists[0]?.name} (${trackId})`,
  );
  return { merged: true, artistIdsNeedingEnrichment };
}

/**
 * Opportunistic merge from a payload already in hand (recently-played
 * poll, privacy-import search result): if any of these tracks is
 * currently synthetic (or legacy-incomplete) in the DB, merge it now
 * with no extra Spotify call for the track. Simplified artists queue
 * for the worker. Incomplete payloads are skipped without stamping —
 * the worker's own fetch may still succeed — and failures are logged
 * per track, never thrown to the caller.
 */
export async function mergeSyntheticTracksFromPayload(
  spotifyTracks: SpotifyTrack[],
): Promise<number> {
  const byId = new Map<string, SpotifyTrack>();
  for (const track of spotifyTracks) {
    if (isCompletePayload(track) && !byId.has(track.id)) {
      byId.set(track.id, track);
    }
  }
  if (byId.size === 0) {
    return 0;
  }
  const candidates = (await TrackModel.find({ id: { $in: [...byId.keys()] } })
    .select("id album artists synthetic")
    .lean()) as unknown as Track[];
  let merged = 0;
  for (const candidate of candidates) {
    if (!candidate.synthetic && hasCompleteLinkage(candidate)) {
      continue;
    }
    try {
      const result = await mergeEnrichedTrack(byId.get(candidate.id)!);
      if (result.merged) {
        merged += 1;
      }
    } catch (error) {
      logger.error(
        `[Enrichment] payload merge failed for track ${candidate.id}; worker will retry`,
        error,
      );
    }
  }
  return merged;
}

export interface EnrichmentStatus {
  /** Synthetic tracks referenced by this user's plays, due now. */
  waiting: number;
  /** Synthetic tracks referenced by this user's plays, parked until retry. */
  parked: number;
  /** Of waiting+parked, tracks Spotify already failed to resolve once. */
  attempted: number;
  /** Back-compat alias of `parked`. */
  retryScheduled: number;
  /** Real-id artists referenced by this user's plays, awaiting details. */
  pendingArtists: number;
  /** Real-id artists referenced by this user's plays, parked until retry. */
  parkedArtists: number;
  /**
   * ISO time until which enrichment is paused (Spotify rate-limit
   * gate, user-action quiet period, or quota budget), or null when
   * it may run on its next pass. Lets Settings say "paused until
   * HH:MM" instead of a waiting count that never moves unexplained.
   */
  pausedUntil: string | null;
  pauseReason: "rate-limit-gate" | EnrichmentPauseReason | null;
  /** Pacing in effect, so the client can set expectations honestly. */
  batchSize: number;
  intervalSeconds: number;
  hourlyBudgetUsed: number;
  hourlyBudget: number;
}

/**
 * Status for one user, inverted query: synthetic ids first (bounded
 * by the enrichment queue), then count only this owner's infos
 * referencing them — never a distinct over all of the owner's plays.
 * `waiting` is due-now work; parked tracks are reported separately so
 * the client does not poll forever for a weekly retry.
 */
export async function getEnrichmentStatus(
  userId: string,
): Promise<EnrichmentStatus> {
  const owner = new Types.ObjectId(userId);
  const now = Date.now();
  const isParked = (nextRetryAt?: Date) =>
    Boolean(nextRetryAt && new Date(nextRetryAt).getTime() > now);

  const syntheticTracks = (await TrackModel.find({ synthetic: true })
    .select("id enrichmentAttemptedAt enrichmentNextRetryAt")
    .lean()) as unknown as Track[];
  const dueTrackIds = syntheticTracks
    .filter((t) => !isParked(t.enrichmentNextRetryAt))
    .map((t) => t.id);
  const parkedTrackIds = syntheticTracks
    .filter((t) => isParked(t.enrichmentNextRetryAt))
    .map((t) => t.id);
  const attemptedById = new Map(
    syntheticTracks.map((t) => [t.id, Boolean(t.enrichmentAttemptedAt)]),
  );
  const ownerTrackIds = async (ids: string[]) =>
    ids.length ? InfosModel.distinct("id", { owner, id: { $in: ids } }) : [];
  const [waitingIds, parkedIds] = await Promise.all([
    ownerTrackIds(dueTrackIds),
    ownerTrackIds(parkedTrackIds),
  ]);

  const pendingArtistDocs = (await ArtistModel.find({
    synthetic: true,
    id: { $not: SYNTHETIC_REF },
  })
    .select("id enrichmentNextRetryAt")
    .lean()) as unknown as Artist[];
  const dueArtistIds = new Set(
    pendingArtistDocs
      .filter((a) => !isParked(a.enrichmentNextRetryAt))
      .map((a) => a.id),
  );
  const parkedArtistIds = new Set(
    pendingArtistDocs
      .filter((a) => isParked(a.enrichmentNextRetryAt))
      .map((a) => a.id),
  );
  const allPendingArtistIds = [...dueArtistIds, ...parkedArtistIds];
  let pendingArtists = 0;
  let parkedArtists = 0;
  if (allPendingArtistIds.length > 0) {
    const [byPrimary, byArtistIds] = await Promise.all([
      InfosModel.distinct("primaryArtistId", {
        owner,
        primaryArtistId: { $in: allPendingArtistIds },
      }),
      InfosModel.distinct("artistIds", {
        owner,
        artistIds: { $in: allPendingArtistIds },
      }),
    ]);
    for (const artistId of uniq([...byPrimary, ...byArtistIds])) {
      if (dueArtistIds.has(artistId)) {
        pendingArtists += 1;
      } else if (parkedArtistIds.has(artistId)) {
        parkedArtists += 1;
      }
    }
  }

  const statusNow = Date.now();
  const gateUntil = spotifyHttpClientFactory.rateLimitedUntil();
  const allowance = enrichmentPacer.check(
    enrichmentPacingConfig.batchSize,
    statusNow,
  );
  // Longest of gate vs quiet/budget pause, with matching reason:
  // reporting the gate alone understates a longer pacing pause.
  const { pausedUntilMs, pauseReason } = resolveEnrichmentPause(
    gateUntil,
    allowance,
    statusNow,
  );
  return {
    waiting: waitingIds.length,
    parked: parkedIds.length,
    attempted: [...waitingIds, ...parkedIds].filter((id) =>
      attemptedById.get(id),
    ).length,
    retryScheduled: parkedIds.length,
    pendingArtists,
    parkedArtists,
    pausedUntil: pausedUntilMs ? new Date(pausedUntilMs).toISOString() : null,
    pauseReason,
    batchSize: enrichmentPacingConfig.batchSize,
    intervalSeconds: Math.round(enrichmentPacingConfig.intervalMs / 1000),
    hourlyBudgetUsed: enrichmentPacer.usage(statusNow).hourly,
    hourlyBudget: enrichmentPacingConfig.hourlyBudget,
  };
}

/** Park a track/artist Spotify cannot resolve: long-interval retry. */
const stampTrackNotFound = (trackId: string) =>
  TrackModel.updateOne(
    { id: trackId, synthetic: true },
    {
      $set: {
        enrichmentAttemptedAt: new Date(),
        enrichmentNextRetryAt: new Date(Date.now() + NOT_FOUND_RETRY_MS),
      },
      $inc: { enrichmentAttempts: 1 },
    },
  );

const stampArtistNotFound = (artistId: string) =>
  ArtistModel.updateOne(
    { id: artistId, synthetic: true },
    {
      $set: {
        enrichmentAttemptedAt: new Date(),
        enrichmentNextRetryAt: new Date(Date.now() + NOT_FOUND_RETRY_MS),
      },
      $inc: { enrichmentAttempts: 1 },
    },
  );

/**
 * Record a failed merge/store attempt. Early failures only stamp
 * attemptedAt (the sort moves the id behind never-attempted ones, a
 * transient DB error retries on a later pass), but after
 * MAX_ENRICHMENT_ATTEMPTS failures the id is parked for the
 * long-interval retry: a deterministic merge failure (duplicate key,
 * schema rejection, ...) must not hot-loop every pass forever.
 * Attempts are read first so the park decision uses the real count;
 * success unsets the counter.
 */
async function stampAttempted(
  kind: "track" | "artist",
  id: string,
): Promise<void> {
  const stored = (await (kind === "track"
    ? TrackModel.findOne({ id, synthetic: true })
        .select("enrichmentAttempts")
        .lean()
    : ArtistModel.findOne({ id, synthetic: true })
        .select("enrichmentAttempts")
        .lean())) as unknown as { enrichmentAttempts?: number } | null;
  if (!stored) {
    return;
  }
  const attempts = (stored.enrichmentAttempts ?? 0) + 1;
  const park = attempts >= MAX_ENRICHMENT_ATTEMPTS;
  if (park) {
    logger.warn(
      `[Enrichment] ${kind} ${id} failed enrichment ${attempts} times; parking it for long-interval retry`,
    );
  }
  const update = {
    $set: {
      enrichmentAttemptedAt: new Date(),
      ...(park
        ? { enrichmentNextRetryAt: new Date(Date.now() + NOT_FOUND_RETRY_MS) }
        : {}),
    },
    $inc: { enrichmentAttempts: 1 },
  };
  if (kind === "track") {
    await TrackModel.updateOne({ id, synthetic: true }, update);
  } else {
    await ArtistModel.updateOne({ id, synthetic: true }, update);
  }
}

const stampTrackAttempted = (trackId: string) =>
  stampAttempted("track", trackId);
const stampArtistAttempted = (artistId: string) =>
  stampAttempted("artist", artistId);

const isPoisonBatchError = (error: unknown) =>
  error instanceof HttpError && (error.status === 400 || error.status === 404);

/** A systemic batch failure (every id rejected): abort, park nothing. */
export class EnrichmentSystemicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnrichmentSystemicError";
  }
}

export interface BatchFetchResult<T> {
  /** Resolved ids: payload, or null for a confirmed poison/missing id. */
  results: Map<string, T | null>;
  /** Ids not resolved (gate/429/systemic/pause abort): left queued, unparked. */
  unresolved: string[];
  /** Error that aborted the batch, after partial results were kept. */
  error?: unknown;
  /** The rate-limit gate stopped us before a (sub-)call. */
  gateBlocked?: boolean;
  /** User-quiet / budget pause stopped us before a (sub-)call. */
  pauseWaitMs?: number;
  pauseReason?: EnrichmentPauseReason;
}

/**
 * Batch-fetch with poison isolation: a 400/404 for the whole batch
 * (one invalid id Spotify rejects outright) bisects until the bad id
 * is a singleton, which resolves as null (parked by the caller).
 *
 * Systemic failure guard: if singleton failures with the same status
 * reach a small threshold, or the bisect call cap is hit, the whole
 * batch is treated as a systemic rejection (bad request shape, app
 * problem, or the batch endpoint no longer existing for this app) —
 * abort WITHOUT parking any of the singleton failures, since they
 * may all be false. When a single-id fetcher is supplied, a systemic
 * batch failure then falls back to single-id calls (GET /tracks/{id}
 * / GET /artists/{id}) for the unresolved ids: if singles succeed,
 * the batch endpoint was the problem and enrichment carries on; if
 * singles also 400/404 across the board, it stays systemic and
 * nothing is parked. Partial results are always preserved, including
 * when a 429, the rate-limit gate, an auth error, or a pacing pause
 * aborts mid-bisect; the caller processes them before backing off /
 * trying the next user.
 *
 * Pacing: every (sub-)call first reserves its ids against the
 * enrichment budget and checks the user-quiet pause (see
 * enrichmentPacing), and the rate-limit gate is checked before every
 * sub-call. A click landing mid-bisect therefore stops further
 * enrichment spend at the next sub-call boundary.
 */
async function fetchBatchIsolatingPoison<T>(
  ids: string[],
  fetchBatch: (ids: string[]) => Promise<(T | null)[]>,
  fetchSingle?: (id: string) => Promise<T | null>,
): Promise<BatchFetchResult<T>> {
  const results = new Map<string, T | null>();
  const unresolved: string[] = [];
  const singletonFailures: { id: string; status: number }[] = [];
  let error: unknown;
  let gateBlocked = false;
  let pauseWaitMs: number | undefined;
  let pauseReason: EnrichmentPauseReason | undefined;
  let calls = 0;

  const stopped = () => Boolean(error || gateBlocked || pauseWaitMs);

  /** Reserve budget + honour user-quiet before spending a call. */
  const reserveOrPause = (units: number): boolean => {
    const allowance = enrichmentPacer.reserve(units, Date.now());
    if (!allowance.allowed) {
      pauseWaitMs = allowance.waitMs;
      pauseReason = allowance.reason;
      logger.info(
        `[Enrichment] pausing before Spotify call (${allowance.reason}, ${Math.ceil(allowance.waitMs / 1000)}s); user actions and quota budget win over enrichment`,
      );
      return false;
    }
    return true;
  };

  const visit = async (batch: string[]): Promise<void> => {
    if (batch.length === 0) {
      return;
    }
    if (stopped()) {
      unresolved.push(...batch);
      return;
    }
    if (spotifyHttpClientFactory.rateLimitedUntil() > Date.now()) {
      gateBlocked = true;
      unresolved.push(...batch);
      return;
    }
    if (calls >= MAX_BISECT_CALLS) {
      error = new EnrichmentSystemicError(
        `poison-bisect call cap (${MAX_BISECT_CALLS}) reached; aborting batch without parking unresolved ids`,
      );
      unresolved.push(...batch);
      return;
    }
    if (!reserveOrPause(batch.length)) {
      unresolved.push(...batch);
      return;
    }
    calls += 1;
    let batchResults: (T | null)[];
    try {
      batchResults = await fetchBatch(batch);
    } catch (fetchError) {
      if (fetchError instanceof RateLimitGateError) {
        // Gate tripped while queued / before the auth retry: no call
        // was spent. Report gateBlocked (caller waits out the gate),
        // keep partial results, leave the rest queued unparked.
        gateBlocked = true;
        unresolved.push(...batch);
        return;
      }
      if (!isPoisonBatchError(fetchError)) {
        // 429 / quota / queue deadline / auth / 5xx: abort, keep
        // partial results, leave this sub-batch queued unparked.
        error = fetchError;
        unresolved.push(...batch);
        return;
      }
      if (batch.length === 1) {
        singletonFailures.push({
          id: batch[0]!,
          status: (fetchError as HttpError).status,
        });
        const sameStatus = singletonFailures.filter(
          (failure) => failure.status === (fetchError as HttpError).status,
        ).length;
        if (sameStatus >= MAX_SINGLETON_POISON_FAILURES) {
          error = new EnrichmentSystemicError(
            `${sameStatus} singleton ids rejected with HTTP ${(fetchError as HttpError).status}; treating as systemic failure and parking none of them`,
          );
        }
        return;
      }
      const mid = Math.ceil(batch.length / 2);
      await visit(batch.slice(0, mid));
      await visit(batch.slice(mid));
      return;
    }
    batch.forEach((id, index) => {
      results.set(id, batchResults[index] ?? null);
    });
  };

  await visit(ids);

  if (error instanceof EnrichmentSystemicError && fetchSingle) {
    // The batch endpoint may be gone for this app (Feb 2026 changes)
    // while single-id endpoints still work. Try singles for every
    // id the batch path could not resolve, budget/quiet/gate
    // permitting. Only a clean sweep with at least one success (or
    // fewer than the systemic threshold of not-founds) clears the
    // systemic error; singles failing across the board keeps it, so
    // healthy ids are never parked on an endpoint problem.
    const candidates = uniq([
      ...singletonFailures.map((failure) => failure.id),
      ...unresolved,
    ]).filter((id) => !results.has(id));
    unresolved.length = 0;
    const notFound: string[] = [];
    let successes = 0;
    let fallbackError: unknown;
    for (let index = 0; index < candidates.length; index += 1) {
      const id = candidates[index]!;
      if (spotifyHttpClientFactory.rateLimitedUntil() > Date.now()) {
        gateBlocked = true;
        unresolved.push(...candidates.slice(index));
        break;
      }
      if (!reserveOrPause(1)) {
        unresolved.push(...candidates.slice(index));
        break;
      }
      try {
        const payload = await fetchSingle(id);
        if (payload) {
          results.set(id, payload);
          successes += 1;
        } else {
          notFound.push(id);
        }
      } catch (fetchError) {
        if (fetchError instanceof RateLimitGateError) {
          gateBlocked = true;
        } else {
          fallbackError = fetchError;
        }
        unresolved.push(...candidates.slice(index));
        break;
      }
    }
    if (!gateBlocked && !pauseWaitMs && !fallbackError) {
      if (successes > 0 || notFound.length < MAX_SINGLETON_POISON_FAILURES) {
        logger.warn(
          `[Enrichment] batch endpoint failed systemically but single-id fallback resolved ${successes} id(s) (${notFound.length} not found); continuing with single-id results`,
        );
        for (const id of notFound) {
          results.set(id, null);
        }
        error = undefined;
        singletonFailures.length = 0;
      } else {
        // Singles 400/404 across the board too: genuinely systemic
        // (or every id really is gone, indistinguishable) — park
        // none, retry on the long backoff.
        unresolved.push(...notFound);
      }
    } else {
      // Paused/gated/errored mid-fallback: ids already resolved stay
      // resolved, the rest (incl. not-founds not yet confirmed by a
      // completed sweep) stay queued unparked.
      unresolved.push(...notFound);
      if (fallbackError) {
        error = fallbackError;
      } else if (gateBlocked || pauseWaitMs) {
        error = undefined;
      }
    }
  } else if (error instanceof EnrichmentSystemicError) {
    // Singleton failures may all be false positives of a systemic
    // rejection: leave them queued instead of parking them for a week.
    unresolved.push(...singletonFailures.map((failure) => failure.id));
  } else {
    for (const failure of singletonFailures) {
      logger.warn(
        `[Enrichment] Spotify rejected id ${failure.id} (HTTP ${failure.status}); parking it for long-interval retry`,
      );
      results.set(failure.id, null);
    }
  }
  return { results, unresolved, error, gateBlocked, pauseWaitMs, pauseReason };
}

async function storeFullArtist(artist: SpotifyArtist) {
  // Only $set non-empty fields: an empty images/genres array in the
  // payload must not clobber details an earlier fetch already stored.
  const upsert = buildUpsert([
    ["external_urls", artist.external_urls, {}],
    ["genres", artist.genres, []],
    ["href", artist.href, ""],
    ["images", artist.images, []],
    ["name", artist.name, UNKNOWN_ARTIST_NAME],
    ["type", artist.type, "artist"],
    ["uri", artist.uri, ""],
  ]);
  (upsert.$setOnInsert ??= {}).id = artist.id;
  await ArtistModel.updateOne(
    { id: artist.id },
    {
      ...upsert,
      $unset: {
        synthetic: 1,
        enrichmentAttemptedAt: 1,
        enrichmentNextRetryAt: 1,
        enrichmentAttempts: 1,
      },
    },
    { upsert: true },
  );
}

export interface EnrichArtistsResult {
  gateBlocked?: boolean;
  pauseWaitMs?: number;
  pauseReason?: EnrichmentPauseReason;
  error?: unknown;
}

/**
 * Fetch full artists (images/genres) for real ids still marked
 * synthetic. DB-first: already-enriched and parked artists are skipped
 * without a call; invalid ids are parked instead of poisoning a batch.
 * Partial results are stored before any gate/pause/error is
 * reported, and the caller must honour them (back off / next user).
 * One tiny batch per call: ids beyond the batch size stay queued for
 * a later pass, so a pass never fires several calls back-to-back.
 */
async function enrichArtists(
  api: SpotifyAPI,
  artistIds: string[],
): Promise<EnrichArtistsResult> {
  const ids = uniq(artistIds).filter((id) => !isSyntheticArtistId(id));
  if (ids.length === 0) {
    return {};
  }
  const validIds: string[] = [];
  for (const id of ids) {
    if (isSpotifyId(id)) {
      validIds.push(id);
    } else {
      logger.warn(
        `[Enrichment] queued artist has invalid Spotify id ${id}; parking it`,
      );
      await stampArtistNotFound(id).catch((stampError) =>
        logger.error(`[Enrichment] failed to park artist ${id}`, stampError),
      );
    }
  }
  if (validIds.length === 0) {
    return {};
  }
  const stored = (await ArtistModel.find({ id: { $in: validIds } })
    .select("id synthetic enrichmentNextRetryAt")
    .lean()) as unknown as Artist[];
  const now = Date.now();
  const storedIds = new Set(stored.map((artist) => artist.id));
  const dueIds = [
    // Missing entirely (deleted/raced): fetch and upsert the full doc.
    ...validIds.filter((id) => !storedIds.has(id)),
    ...stored
      .filter(
        (artist) =>
          artist.synthetic &&
          (!artist.enrichmentNextRetryAt ||
            new Date(artist.enrichmentNextRetryAt).getTime() <= now),
      )
      .map((artist) => artist.id),
  ];
  const idsChunk = dueIds.slice(0, ARTIST_BATCH_SIZE);
  if (dueIds.length > idsChunk.length) {
    logger.info(
      `[Enrichment] ${dueIds.length - idsChunk.length} artist(s) deferred to later passes (batch size ${ARTIST_BATCH_SIZE})`,
    );
  }
  const fetched = await fetchBatchIsolatingPoison(
    idsChunk,
    (batch) => api.getArtistsBatch(batch),
    async (id) => (await api.getArtist(id, { priority: "low" })) ?? null,
  );
  for (const [artistId, artist] of fetched.results) {
    try {
      if (artist && artist.id === artistId && artist.name?.trim()) {
        await storeFullArtist(artist);
      } else {
        if (artist && artist.id !== artistId) {
          logger.warn(
            `[Enrichment] Spotify returned artist ${artist.id} for requested ${artistId}; parking the requested id`,
          );
        } else if (artist) {
          logger.warn(
            `[Enrichment] Spotify returned incomplete artist payload for ${artistId}; parking it`,
          );
        }
        await stampArtistNotFound(artistId);
      }
    } catch (storeError) {
      logger.error(
        `[Enrichment] failed to store/park artist ${artistId}; continuing batch`,
        storeError,
      );
      // Count the failure so a deterministic store error parks
      // after MAX_ENRICHMENT_ATTEMPTS instead of head-of-line
      // blocking the artist queue every pass.
      await stampArtistAttempted(artistId).catch((stampError) =>
        logger.error(
          `[Enrichment] failed to stamp attempted artist ${artistId}`,
          stampError,
        ),
      );
    }
  }
  if (fetched.gateBlocked) {
    logger.warn(
      "[Enrichment] rate-limit gate active; pausing artist enrichment",
    );
    return { gateBlocked: true };
  }
  if (fetched.pauseWaitMs) {
    return {
      pauseWaitMs: fetched.pauseWaitMs,
      pauseReason: fetched.pauseReason,
    };
  }
  if (fetched.error) {
    return { error: fetched.error };
  }
  return {};
}

const dueFilter = (now: Date) => ({
  $or: [
    { enrichmentNextRetryAt: { $exists: false } },
    { enrichmentNextRetryAt: null },
    { enrichmentNextRetryAt: { $lte: now } },
  ],
});

type DueWorkKind = "tracks" | "artists";

let passCounter = 0;

const userCooldownUntil = new Map<string, number>();
let lastNoUsableUserWarnAt = 0;

interface CandidateUser {
  _id: Types.ObjectId;
  username: string;
  admin?: boolean;
}

/**
 * Users whose token may be spent at all: refresh token + Spotify id
 * present, not in auth cooldown. Admin first, then oldest. Capped:
 * this is a personal instance, and an unbounded candidate list would
 * let one pass burn through every account on auth failures.
 */
async function usableCandidateUsers(): Promise<CandidateUser[]> {
  const users = (await UserModel.find({
    refreshToken: { $nin: [null, ""] },
    spotifyId: { $nin: [null, ""] },
  })
    .sort({ admin: -1, _id: 1 })
    .limit(MAX_CANDIDATE_USERS)
    .select("_id username admin")
    .lean()) as unknown as CandidateUser[];
  const now = Date.now();
  return users.filter(
    (user) => (userCooldownUntil.get(user._id.toString()) ?? 0) <= now,
  );
}

/** Owners per due id: whose plays reference each track/artist. */
async function ownersById(
  kind: DueWorkKind,
  ids: string[],
): Promise<Map<string, Set<string>>> {
  const owners = new Map<string, Set<string>>();
  if (ids.length === 0) {
    return owners;
  }
  const rows =
    kind === "tracks"
      ? await InfosModel.aggregate([
          { $match: { id: { $in: ids } } },
          { $group: { _id: "$id", owners: { $addToSet: "$owner" } } },
        ])
      : await InfosModel.aggregate([
          {
            $match: {
              $or: [
                { primaryArtistId: { $in: ids } },
                { artistIds: { $in: ids } },
              ],
            },
          },
          {
            $project: {
              artistId: {
                $setUnion: [
                  ["$primaryArtistId"],
                  { $ifNull: ["$artistIds", []] },
                ],
              },
              owner: 1,
            },
          },
          { $unwind: "$artistId" },
          { $match: { artistId: { $in: ids } } },
          { $group: { _id: "$artistId", owners: { $addToSet: "$owner" } } },
        ]);
  for (const row of rows as { _id: string; owners: Types.ObjectId[] }[]) {
    owners.set(
      row._id,
      new Set((row.owners ?? []).map((owner) => owner.toString())),
    );
  }
  return owners;
}

interface PlannedWork {
  kind: DueWorkKind;
  candidate: CandidateUser;
  /** Authorised ids: owned by the candidate, or genuinely ownerless. */
  ids: string[];
  /** Invalid ids parked while scanning (progress even if ids empty). */
  parkedInvalid: number;
}

interface PlanResult {
  plan: PlannedWork | null;
  /** Due ids seen while scanning (0 = queue empty for this kind). */
  dueSeen: number;
  parkedInvalid: number;
}

/**
 * Partition the due queue by owner usability and plan one batch.
 *
 * Cross-user quota rule, per id (not per batch): only an owner's
 * token may be spent on their plays, so a tokenless (or broken-token)
 * user who imports a fabricated history cannot burn an admin's quota.
 * The scan walks the whole due queue in pages — past batches whose
 * owners are all unusable, which therefore cannot head-of-line block
 * later work forever — and collects, in queue order, up to one batch
 * of ids owned by the chosen candidate plus genuinely ownerless ids
 * (no plays, or every owner account deleted). Ids owned only by
 * unusable owners are left queued untouched. The candidate is the
 * highest-priority usable owner of the first executable owned id;
 * ownerless-only work falls back to the first usable user.
 *
 * Invalid ids found while scanning are parked after the scan (parking
 * mid-scan would shift the offset pages). Scanning stops as soon as
 * the batch is full, so the common case reads one page.
 */
async function planWork(kind: DueWorkKind): Promise<PlanResult> {
  const batchSize = kind === "tracks" ? TRACK_BATCH_SIZE : ARTIST_BATCH_SIZE;
  const candidates = await usableCandidateUsers();
  const invalidIds: string[] = [];
  const authorised: string[] = [];
  const ownerlessBuffer: string[] = [];
  let chosen: CandidateUser | null = null;
  let dueSeen = 0;
  let offset = 0;

  const parkInvalid = async () => {
    for (const id of invalidIds) {
      logger.warn(
        `[Enrichment] synthetic ${kind === "tracks" ? "track" : "artist"} has invalid Spotify id ${id}; parking it`,
      );
      const stamp =
        kind === "tracks" ? stampTrackNotFound : stampArtistNotFound;
      await stamp(id).catch((error) =>
        logger.error(`[Enrichment] failed to park ${id}`, error),
      );
    }
    return invalidIds.length;
  };

  for (;;) {
    const now = new Date();
    const page =
      kind === "tracks"
        ? await TrackModel.find({ synthetic: true, ...dueFilter(now) })
            .sort({ enrichmentAttemptedAt: 1, _id: 1 })
            .skip(offset)
            .limit(OWNER_SCAN_PAGE_SIZE)
            .select("id")
            .lean()
        : await ArtistModel.find({
            synthetic: true,
            id: { $not: SYNTHETIC_REF },
            ...dueFilter(now),
          })
            .sort({ enrichmentAttemptedAt: 1, _id: 1 })
            .skip(offset)
            .limit(OWNER_SCAN_PAGE_SIZE)
            .select("id")
            .lean();
    if (page.length === 0) {
      break;
    }
    dueSeen += page.length;
    offset += page.length;
    const validIds: string[] = [];
    for (const doc of page) {
      if (isSpotifyTrackId(doc.id)) {
        validIds.push(doc.id);
      } else {
        invalidIds.push(doc.id);
      }
    }
    if (candidates.length === 0) {
      // Nobody can pay for anything; parking the head page's invalid
      // ids is the only progress available. Do not scan the whole
      // queue every minute proving it again.
      break;
    }
    const owners = await ownersById(kind, validIds);
    // Which of these owners still exist? Plays whose owners are all
    // deleted accounts are genuinely ownerless.
    const pageOwnerIds = uniq(
      validIds.flatMap((id) => [...(owners.get(id) ?? [])]),
    );
    const existingOwners = new Set(
      (
        await UserModel.find({
          _id: { $in: pageOwnerIds.map((id) => new Types.ObjectId(id)) },
        })
          .select("_id")
          .lean()
      ).map((user) => user._id.toString()),
    );

    for (const id of validIds) {
      if (authorised.length >= batchSize) {
        break;
      }
      const idOwners = owners.get(id) ?? new Set<string>();
      const existingIdOwners = [...idOwners].filter((owner) =>
        existingOwners.has(owner),
      );
      if (existingIdOwners.length === 0) {
        // Genuinely ownerless: any candidate may pay.
        if (chosen) {
          authorised.push(id);
        } else {
          ownerlessBuffer.push(id);
          if (ownerlessBuffer.length >= batchSize) {
            chosen = candidates[0]!;
            authorised.push(...ownerlessBuffer);
          }
        }
        continue;
      }
      const usableOwners = candidates.filter((user) =>
        idOwners.has(user._id.toString()),
      );
      if (usableOwners.length === 0) {
        continue; // left queued; scan past it
      }
      if (!chosen) {
        chosen = usableOwners[0]!;
        // Ownerless ids seen earlier may ride along on this token.
        authorised.push(...ownerlessBuffer.slice(0, batchSize - 1));
        ownerlessBuffer.length = 0;
      }
      if (idOwners.has(chosen._id.toString())) {
        authorised.push(id);
      }
      // Owned by a different usable owner: left for their batch.
    }
    if (authorised.length >= batchSize || page.length < OWNER_SCAN_PAGE_SIZE) {
      break;
    }
  }

  const parkedInvalid = await parkInvalid();
  if (!chosen && ownerlessBuffer.length > 0 && candidates.length > 0) {
    chosen = candidates[0]!;
    authorised.push(...ownerlessBuffer.slice(0, batchSize));
  }
  if (!chosen || authorised.length === 0) {
    return { plan: null, dueSeen, parkedInvalid };
  }
  return {
    plan: {
      kind,
      candidate: chosen,
      ids: authorised.slice(0, batchSize),
      parkedInvalid,
    },
    dueSeen,
    parkedInvalid,
  };
}

/**
 * Errors that mean "this user's credentials are unusable" rather than
 * "Spotify/the app is limiting us": try the next candidate (with a
 * cooldown for this one) instead of wedging or backing off globally.
 * A 403 whose body talks about quota/rate limits is app-level and is
 * NOT user-specific. A transient token-refresh failure (429/5xx/
 * network) is explicitly NOT user-specific: no cooldown, global
 * backoff instead.
 */
const isUserSpecificError = (error: unknown): boolean => {
  if (error instanceof SpotifyTransientTokenError) {
    return false;
  }
  if (error instanceof SpotifyAuthError) {
    return true;
  }
  if (error instanceof HttpError) {
    if (error.status === 401) {
      return true;
    }
    if (error.status === 403) {
      return !/quota|rate.?limit/i.test(error.body ?? "");
    }
  }
  return false;
};

export interface EnrichmentPassResult {
  didWork: boolean;
  /** Set when the Spotify rate-limit gate is holding us off. */
  gateWaitMs?: number;
  /** Set when user-quiet / quota budget is holding us off. */
  pauseWaitMs?: number;
  pauseReason?: EnrichmentPauseReason;
  /** Queued work exists but no candidate user has a usable token. */
  noUsableUser?: boolean;
}

/**
 * Execute one planned batch with the candidate's token. Only the
 * authorised ids from the owner partition are ever touched: the
 * re-query is filtered to exactly those ids still synthetic/due, so
 * a retry or a queue that changed since planning can never expand
 * the batch onto another user's plays. Partial batch results are
 * merged/stored before any error is thrown.
 */
async function executeWork(
  api: SpotifyAPI,
  kind: DueWorkKind,
  authorisedIds: string[],
): Promise<EnrichmentPassResult> {
  const now = new Date();
  const stillDue =
    kind === "artists"
      ? await ArtistModel.find({
          $and: [
            { id: { $in: authorisedIds } },
            { id: { $not: SYNTHETIC_REF } },
          ],
          synthetic: true,
          ...dueFilter(now),
        })
          .select("id")
          .lean()
      : await TrackModel.find({
          id: { $in: authorisedIds },
          synthetic: true,
          ...dueFilter(now),
        })
          .select("id")
          .lean();
  const stillDueIds = new Set(stillDue.map((doc) => doc.id));
  const ids = authorisedIds.filter((id) => stillDueIds.has(id));
  if (ids.length === 0) {
    return { didWork: true };
  }

  if (kind === "artists") {
    const result = await enrichArtists(api, ids);
    if (result.gateBlocked) {
      return {
        didWork: true,
        gateWaitMs: Math.max(
          0,
          spotifyHttpClientFactory.rateLimitedUntil() - Date.now(),
        ),
      };
    }
    if (result.pauseWaitMs) {
      return {
        didWork: true,
        pauseWaitMs: result.pauseWaitMs,
        pauseReason: result.pauseReason,
      };
    }
    if (result.error) {
      throw result.error;
    }
    return { didWork: true };
  }

  const fetched = await fetchBatchIsolatingPoison(
    ids,
    (batch) => api.getTracksBatch(batch),
    async (id) => (await api.getTrack(id, { priority: "low" })) ?? null,
  );

  // Process every resolved id, whatever aborted the rest of the batch.
  // Per-track try/catch: one failing merge never blocks its batch.
  const artistIdsNeedingEnrichment: string[] = [];
  let merged = 0;
  let parked = 0;
  for (const trackId of ids) {
    if (!fetched.results.has(trackId)) {
      continue; // unresolved: stays queued, unparked
    }
    const spotifyTrack = fetched.results.get(trackId);
    try {
      if (!spotifyTrack) {
        await stampTrackNotFound(trackId);
        parked += 1;
        continue;
      }
      const result = await mergeEnrichedTrack(spotifyTrack, trackId);
      if (result.incomplete) {
        logger.warn(
          `[Enrichment] Spotify returned incomplete payload for track ${trackId} (empty name/artists or missing album); parking it for long-interval retry`,
        );
        await stampTrackNotFound(trackId);
        parked += 1;
        continue;
      }
      if (result.merged) {
        merged += 1;
      }
      artistIdsNeedingEnrichment.push(...result.artistIdsNeedingEnrichment);
    } catch (error) {
      logger.error(
        `[Enrichment] merge failed for track ${trackId}; continuing batch, track stays queued`,
        error,
      );
      await stampTrackAttempted(trackId).catch((stampError) =>
        logger.error(
          `[Enrichment] failed to stamp attempted track ${trackId}`,
          stampError,
        ),
      );
    }
  }
  logger.info(
    `[Enrichment] batch of ${ids.length}: ${merged} enriched, ${parked} parked, ${fetched.unresolved.length} unresolved (left queued)`,
  );

  if (fetched.gateBlocked) {
    return {
      didWork: true,
      gateWaitMs: Math.max(
        0,
        spotifyHttpClientFactory.rateLimitedUntil() - Date.now(),
      ),
    };
  }
  if (fetched.pauseWaitMs) {
    return {
      didWork: true,
      pauseWaitMs: fetched.pauseWaitMs,
      pauseReason: fetched.pauseReason,
    };
  }
  if (fetched.error) {
    throw fetched.error;
  }

  // No inline artist call: one batch call per pass, minutes apart,
  // is the pacing contract. Simplified artists from this batch stay
  // synthetic (real id) and are picked up by artist passes (every
  // fourth pass prefers artists, so they cannot starve).
  const deferredArtistIds = uniq(artistIdsNeedingEnrichment);
  if (deferredArtistIds.length > 0) {
    logger.info(
      `[Enrichment] ${deferredArtistIds.length} artist(s) queued for artist passes (no inline artist call; one batch per pass)`,
    );
  }
  return { didWork: true };
}

let passInFlight = false;

/**
 * One worker pass: one tiny batch (default 5) of synthetic tracks
 * via one batch call, or the same number of queued real-id artists
 * — always partitioned so the token spent belongs to an owner
 * of every owned id in the batch. Tracks are the main queue, but the
 * artist queue must not starve behind a long track backlog: every
 * fourth pass prefers artists, and if the preferred kind has no
 * executable work the other kind is tried in the same pass. Throws on
 * 429/quota/queue-deadline/systemic/transient errors so the loop can
 * back off; never throws for individual missing tracks, and auth
 * failures cool that candidate down and re-plan (the partition then
 * excludes them) instead of wedging.
 */
export async function enrichOnce(): Promise<EnrichmentPassResult> {
  if (passInFlight) {
    return { didWork: false };
  }
  passInFlight = true;
  try {
    // DB-only repair first (startup + periodic), gate or no gate.
    await maybeSweep();
    const gateUntil = spotifyHttpClientFactory.rateLimitedUntil();
    if (gateUntil > Date.now()) {
      return { didWork: false, gateWaitMs: gateUntil - Date.now() };
    }
    // User priority + quota budget, checked before planning so a
    // click (or an exhausted budget) pauses enrichment without even
    // scanning the queue. Re-checked at every sub-call via reserve.
    const allowance = enrichmentPacer.check(
      enrichmentPacingConfig.batchSize,
      Date.now(),
    );
    if (!allowance.allowed) {
      return {
        didWork: false,
        pauseWaitMs: allowance.waitMs,
        pauseReason: allowance.reason,
      };
    }
    passCounter += 1;
    const preferred: DueWorkKind = passCounter % 4 === 0 ? "artists" : "tracks";
    const kindOrder: DueWorkKind[] =
      preferred === "artists" ? ["artists", "tracks"] : ["tracks", "artists"];
    let dueSeen = 0;
    let parkedInvalid = 0;
    for (let attempt = 0; attempt < MAX_CANDIDATE_ATTEMPTS; attempt += 1) {
      let planned: PlannedWork | null = null;
      for (const kind of kindOrder) {
        const result = await planWork(kind);
        dueSeen = Math.max(dueSeen, result.dueSeen);
        parkedInvalid += result.parkedInvalid;
        if (result.plan) {
          planned = result.plan;
          break;
        }
      }
      if (!planned) {
        if (dueSeen === 0) {
          return { didWork: parkedInvalid > 0 };
        }
        if (Date.now() - lastNoUsableUserWarnAt > 10 * 60 * 1000) {
          lastNoUsableUserWarnAt = Date.now();
          logger.warn(
            `[Enrichment] due enrichment work exists but no owner of those plays has a usable Spotify token (missing or in auth cooldown); that work stays queued and no other user's quota will be spent on it`,
          );
        }
        return { didWork: parkedInvalid > 0, noUsableUser: true };
      }
      try {
        return await executeWork(
          new SpotifyAPI(planned.candidate._id.toString()),
          planned.kind,
          planned.ids,
        );
      } catch (error) {
        if (error instanceof RateLimitGateError) {
          return {
            didWork: true,
            gateWaitMs: Math.max(0, error.gateUntil - Date.now()),
          };
        }
        if (!isUserSpecificError(error)) {
          throw error;
        }
        userCooldownUntil.set(
          planned.candidate._id.toString(),
          Date.now() + USER_COOLDOWN_MS,
        );
        logger.warn(
          `[Enrichment] token for ${planned.candidate.username} is unusable (${error instanceof Error ? error.message : error}); cooling that user down for ${USER_COOLDOWN_MS / 60000}min and re-planning without them`,
        );
      }
    }
    logger.warn(
      `[Enrichment] candidate attempt cap (${MAX_CANDIDATE_ATTEMPTS}) reached; enrichment paused until a token is fixed or cooldowns expire`,
    );
    return { didWork: parkedInvalid > 0, noUsableUser: true };
  } finally {
    passInFlight = false;
  }
}

let workerStarted = false;

/**
 * Start the background enrichment loop exactly once per process.
 * Pacing: one tiny batch, then minutes (default 4min); a longer
 * yield after a rate-limit gate episode so the poller goes first;
 * user-quiet/budget pauses wait out the pause (capped, rechecked);
 * exponential backoff on
 * 429/quota/systemic/transient failures. A queue deadline is NOT a
 * rate limit (low-priority work yielding to the poller), so it waits
 * one pacing interval without growing the backoff. The queue is the
 * synthetic flags in Mongo, so a restart simply resumes, and the
 * first pass runs the reconciliation sweep.
 */
export function startEnrichmentWorker() {
  if (workerStarted) {
    return;
  }
  workerStarted = true;
  logger.info(
    `[Enrichment] deferred-enrichment worker started (batch ${enrichmentPacingConfig.batchSize} ids every ${Math.round(enrichmentPacingConfig.intervalMs / 1000)}s, budget ${enrichmentPacingConfig.hourlyBudget}/hour ${enrichmentPacingConfig.dailyBudget}/day, user-quiet ${Math.round(enrichmentPacingConfig.userQuietMs / 1000)}s; user clicks and the poller win)`,
  );
  void (async () => {
    let backoffMs = INITIAL_BACKOFF_MS;
    let loggedGateUntil = 0;
    let loggedPauseKey = "";
    let postGateYieldPending = false;
    for (;;) {
      let waitMs = IDLE_WAIT_MS;
      // A pass that may have spent quota (did work, or threw after
      // spending) is always followed by at least one pacing
      // interval, whatever shorter pause/gate/backoff wait applied:
      // batches stay minutes apart on every path, not just success.
      let mayHaveSpent = false;
      try {
        const result = await enrichOnce();
        mayHaveSpent = result.didWork;
        if (result.gateWaitMs) {
          const gateUntil = spotifyHttpClientFactory.rateLimitedUntil();
          if (loggedGateUntil !== gateUntil) {
            loggedGateUntil = gateUntil;
            logger.warn(
              `[Enrichment] Spotify rate-limit gate active until ${new Date(gateUntil).toISOString()}; pausing enrichment`,
            );
          }
          postGateYieldPending = true;
          // Wait out the gate, then yield a further minute so the
          // poller (normal priority) resumes before enrichment does.
          waitMs = result.gateWaitMs + POST_GATE_YIELD_MS;
        } else if (result.pauseWaitMs) {
          // User-quiet or quota budget: wait it out (capped so the
          // sweep/status stay fresh on a long budget pause). A pause
          // is not a failure, so backoff does not grow.
          backoffMs = INITIAL_BACKOFF_MS;
          const pauseUntil = Date.now() + result.pauseWaitMs;
          const pauseKey = `${result.pauseReason}:${Math.ceil(pauseUntil / 60000)}`;
          if (loggedPauseKey !== pauseKey) {
            loggedPauseKey = pauseKey;
            logger.info(
              `[Enrichment] paused (${result.pauseReason}) until ${new Date(pauseUntil).toISOString()}; user actions and quota budget win over enrichment`,
            );
          }
          waitMs = Math.min(result.pauseWaitMs, MAX_PAUSE_WAIT_MS);
        } else if (result.didWork) {
          backoffMs = INITIAL_BACKOFF_MS;
          waitMs = postGateYieldPending
            ? Math.max(PRODUCTIVE_WAIT_MS, POST_GATE_YIELD_MS)
            : PRODUCTIVE_WAIT_MS;
          postGateYieldPending = false;
        } else {
          // Idle or no usable user: plain recheck interval, and a
          // successful empty pass clears any grown backoff.
          backoffMs = INITIAL_BACKOFF_MS;
          waitMs = IDLE_WAIT_MS;
        }
      } catch (error) {
        mayHaveSpent = true;
        if (error instanceof RateLimitGateError) {
          postGateYieldPending = true;
          waitMs =
            Math.max(0, error.gateUntil - Date.now()) + POST_GATE_YIELD_MS;
          logger.warn(
            `[Enrichment] rate-limit gate active until ${new Date(error.gateUntil).toISOString()}; pausing enrichment (no call was spent)`,
          );
        } else if (error instanceof QueueDeadlineError) {
          logger.warn(
            `[Enrichment] queue deadline exceeded (low-priority work yielding to the poller, not a rate limit); waiting ${PRODUCTIVE_WAIT_MS / 1000}s. Synthetic tracks stay queued in Mongo.`,
            error.message,
          );
          waitMs = PRODUCTIVE_WAIT_MS;
        } else {
          const isRateLimit =
            error instanceof HttpError &&
            (error.status === 429 ||
              (error.status === 403 &&
                /quota|rate.?limit/i.test(error.body ?? "")));
          const isSystemic = error instanceof EnrichmentSystemicError;
          const isTransientToken = error instanceof SpotifyTransientTokenError;
          logger.warn(
            `[Enrichment] pass failed (${isRateLimit ? "rate limited / quota" : isSystemic ? "systemic batch rejection, nothing parked" : isTransientToken ? "transient token-refresh failure, no user cooled down" : "transient error"}); backing off ${backoffMs / 1000}s. Synthetic tracks stay queued in Mongo.`,
            error instanceof Error ? error.message : error,
          );
          if (isRateLimit) {
            postGateYieldPending = true;
          }
          waitMs = backoffMs;
          backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        }
      }
      if (mayHaveSpent) {
        waitMs = Math.max(waitMs, PRODUCTIVE_WAIT_MS);
      }
      await wait(waitMs);
    }
  })();
}
