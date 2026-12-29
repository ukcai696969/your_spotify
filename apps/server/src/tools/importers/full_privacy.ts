import { readFile, rm } from "fs/promises";

import { Types } from "mongoose";
import { z } from "zod";

import {
  addTrackIdsToUser,
  getCloseTrackIds,
  getUserFromField,
  storeFirstListenedAtIfLess,
} from "../../database";
import { setImporterStateCurrent } from "../../database/queries/importer";
import { Infos } from "../../database/schemas/info";
import { User } from "../../database/schemas/user";
import {
  ensureSyntheticTracks,
  reconcileInfosWithEnrichedTracks,
} from "../../spotify/enrichment";
import {
  acceptedPlayIndices,
  buildSyntheticPlay,
  collapseSyntheticPlays,
  SyntheticPlay,
} from "../../spotify/synthetic";
import { logger } from "../logger";
import { FullPrivacyImporterState, HistoryImporter } from "./types";

/**
 * Extended streaming history ("full privacy") import, file-first.
 *
 * The file itself carries the real track id (spotify_track_uri), track
 * name, album artist and album name for every play, so this importer
 * makes ZERO Spotify calls: plays are stored immediately against
 * synthetic album/artist documents (see spotify/synthetic.ts) and the
 * background enrichment worker fills in real Spotify metadata later.
 * A 429 / quota limit therefore cannot stall or fail the import, and
 * no Spotify token is required to run it.
 *
 * Metadata fields are nullable/optional in the schema: a row with
 * missing names still imports (fallback names, enriched later), and
 * only rows without a valid spotify:track:<22-char> URI, under 30s,
 * or with an unparseable timestamp are skipped.
 */
const fullPrivacyRowSchema = z.object({
  ts: z.string(),
  ms_played: z.number(),
  spotify_track_uri: z.string().nullable().optional(),
  master_metadata_track_name: z.string().nullable().optional(),
  master_metadata_album_artist_name: z.string().nullable().optional(),
  master_metadata_album_album_name: z.string().nullable().optional(),
});

export type FullPrivacyItem = z.infer<typeof fullPrivacyRowSchema>;

/** Plays per DB batch; no Spotify calls, so batches can be large. */
const BATCH_SIZE = 500;

export class FullPrivacyImporter implements HistoryImporter<"full-privacy"> {
  private id: string;

  private userId: string;

  private elements: FullPrivacyItem[] | null;

  private currentItem: number;

  constructor(user: User) {
    this.id = "";
    this.userId = user._id.toString();
    this.elements = null;
    this.currentItem = 0;
  }

  storeItems = async (plays: SyntheticPlay[]) => {
    // Fresh blacklist per batch: plays whose primary artist (synthetic
    // or real) the owner blacklists are flagged exactly like
    // poller-ingested plays, instead of polluting stats until merge.
    const owner = await getUserFromField(
      "_id",
      new Types.ObjectId(this.userId),
      false,
    ).catch(() => null);
    const blacklistedArtists = new Set(
      owner?.settings?.blacklistedArtists ?? [],
    );
    const collapsed = collapseSyntheticPlays(plays);
    // Existing enriched tracks win over synthetic placeholders; plays
    // link to whatever linkage this returns.
    const linkage = await ensureSyntheticTracks(collapsed);
    // One batched dedup query for the whole batch instead of one
    // getCloseTrackId query per play. This (plus the in-batch window
    // check) is what makes resume/re-import duplicate-safe.
    const duplicates = await getCloseTrackIds(
      this.userId,
      plays.map((play) => ({ trackId: play.trackId, date: play.playedAt })),
      60,
    );
    const accepted = acceptedPlayIndices(
      plays.map((play) => ({
        trackId: play.trackId,
        playedAtMs: play.playedAt.getTime(),
      })),
      duplicates,
    );
    const finalInfos: Omit<Infos, "owner">[] = [];
    for (const index of accepted) {
      const play = plays[index]!;
      // ensureSyntheticTracks guarantees a complete linkage; the
      // fallback to this play's own synthetic docs is belt-and-braces
      // so a play is never silently dropped for lack of linkage.
      const link = linkage.get(play.trackId) ?? {
        albumId: play.album.id,
        primaryArtistId: play.artist.id,
        artistIds: [play.artist.id],
      };
      finalInfos.push({
        played_at: play.playedAt,
        id: play.trackId,
        primaryArtistId: link.primaryArtistId,
        albumId: link.albumId,
        artistIds: link.artistIds,
        // The file's ms_played, not the track duration. Enrichment
        // must never rewrite this.
        durationMs: play.msPlayed,
        ...(blacklistedArtists.has(link.primaryArtistId)
          ? { blacklistedBy: "artist" as const }
          : {}),
      });
    }
    if (plays.length > finalInfos.length) {
      logger.info(
        `Skipped ${plays.length - finalInfos.length} duplicate play(s) in import batch`,
      );
    }
    // Store the plays BEFORE advancing the resume point: if storing
    // throws (or the process dies between the two), current stays put
    // and resume reprocesses this batch; dedup drops anything that did
    // land.
    if (finalInfos.length > 0) {
      await addTrackIdsToUser(this.userId, finalInfos);
    }
    // Unconditionally, with ALL plays' track ids: if the enrichment
    // worker merged any of these tracks while the batch was storing,
    // repoint plays at the real album/artists (the merge's own
    // updateMany covers the reverse order). All-duplicate resume
    // batches store nothing new but must still repair pre-existing
    // infos whose track has since been enriched.
    await reconcileInfosWithEnrichedTracks(
      this.userId,
      plays.map((play) => play.trackId),
    );
    // firstListenedAt from ALL plays in the batch, accepted and
    // duplicates alike, before advancing the resume point: on a
    // resume/re-import the earliest batch is all duplicates
    // (finalInfos empty), and deriving the minimum from stored infos
    // only would never repair a firstListenedAt that a crashed first
    // run failed to record.
    if (plays.length > 0) {
      const minPlayedAt = new Date(
        Math.min(...plays.map((play) => play.playedAt.getTime())),
      );
      await storeFirstListenedAtIfLess(this.userId, minPlayedAt);
    }
    await setImporterStateCurrent(this.id, this.currentItem + 1);
  };

  initWithJSONContent = async (content: unknown[]) => {
    // Per-row safeParse: one corrupt row skips that row, it does not
    // fail the whole file (and every other file in the upload).
    const elements: FullPrivacyItem[] = [];
    let invalid = 0;
    let firstError: unknown;
    for (const row of content) {
      const value = fullPrivacyRowSchema.safeParse(row);
      if (value.success) {
        elements.push(value.data);
      } else {
        invalid += 1;
        firstError ??= value.error.issues;
      }
    }
    if (invalid > 0) {
      logger.warn(
        `Extended-history import: skipped ${invalid} invalid row(s) of ${content.length}; first error: ${JSON.stringify(firstError)?.slice(0, 500)}`,
      );
    }
    if (content.length > 0 && elements.length === 0) {
      logger.error(
        "Extended-history import: no valid rows at all — wrong file type? Expected the Extended streaming history JSON (ts / ms_played / spotify_track_uri).",
      );
      return null;
    }
    this.elements = elements;
    return content;
  };

  initWithFiles = async (filePaths: string[]) => {
    const files = await Promise.all(filePaths.map((f) => readFile(f)));
    const filesContent = files.map((f) => JSON.parse(f.toString()));

    const totalContent = filesContent.reduce<unknown[]>((acc, curr) => {
      if (!Array.isArray(curr)) {
        throw new Error("Extended-history file is not a JSON array of plays");
      }
      acc.push(...curr);
      return acc;
    }, []);

    if (!(await this.initWithJSONContent(totalContent))) {
      return false;
    }

    return true;
  };

  init = async (
    existingState: FullPrivacyImporterState | null,
    filePaths: string[],
  ) => {
    try {
      this.currentItem = existingState?.current ?? 0;
      const success = await this.initWithFiles(filePaths);
      if (success) {
        return { total: this.elements!.length };
      }
    } catch (e) {
      logger.error(e);
    }
    return null;
  };

  run = async (id: string) => {
    this.id = id;
    if (!this.elements) {
      return false;
    }
    let plays: SyntheticPlay[] = [];
    let skipped = 0;
    for (let i = this.currentItem; i < this.elements.length; i += 1) {
      this.currentItem = i;
      const play = buildSyntheticPlay(this.elements[i]!);
      if (!play) {
        // Episode/local rows, invalid URI, <30s, or bad timestamp.
        // Skipping one row never fails the import.
        skipped += 1;
        continue;
      }
      plays.push(play);
      if (plays.length >= BATCH_SIZE) {
        logger.info(
          `Importing... (${i + 1}/${this.elements.length}, file-first, no Spotify calls)`,
        );
        await this.storeItems(plays);
        plays = [];
      }
    }
    if (plays.length > 0) {
      await this.storeItems(plays);
      plays = [];
    }
    // Land the resume point/progress on the true end even when the
    // tail of the file was all skipped rows.
    this.currentItem = this.elements.length - 1;
    await setImporterStateCurrent(this.id, this.elements.length);
    logger.info(
      `Extended-history import finished: ${this.elements.length} rows, ${skipped} skipped (not a track / under 30s / invalid). Synthetic tracks will be enriched in the background.`,
    );
    return true;
  };

  cleanup = async (filePaths: string[]) => {
    // Idempotent: rm force + per-file catch, so a missing/already
    // removed upload never fails cleanup (or flips a successful
    // import to failure).
    await Promise.all(
      filePaths.map(async (f) => {
        try {
          await rm(f, { force: true });
        } catch (error) {
          logger.warn(`Failed to remove import upload ${f}`, error);
        }
      }),
    );
  };
}
