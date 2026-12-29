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
import { RecentlyPlayedTrack } from "../../database/schemas/track";
import { User } from "../../database/schemas/user";
import {
  getTracksAlbumsArtists,
  storeTrackAlbumArtist,
} from "../../spotify/dbTools";
import { mergeSyntheticTracksFromPayload } from "../../spotify/enrichment";
import { MAX_FUTURE_SKEW_MS, MIN_PLAYED_AT_MS } from "../../spotify/synthetic";
import { retryImportLookup, SpotifyAPI } from "../apis/spotifyApi";
import { logger } from "../logger";
import { beforeParenthesis, removeDiacritics } from "../misc";
import { getFromCache, setToCache, SpotifyTrackCacheItem } from "./cache";
import { HistoryImporter, PrivacyImporterState } from "./types";

const privacyRowSchema = z.object({
  endTime: z.string(),
  artistName: z.string(),
  trackName: z.string(),
  msPlayed: z.number(),
});

export type PrivacyItem = z.infer<typeof privacyRowSchema>;

/**
 * Parse a privacy-export endTime ("YYYY-MM-DD HH:mm", UTC) with the
 * same sanity window as the Extended-history importer. A corrupt
 * endTime must skip its row: an Invalid Date stored (or fed to the
 * dedup query / firstListenedAt) wedges the import and poisons
 * stats, and a future-dated row is fabricated/corrupt, not a play.
 */
export function parsePrivacyEndTime(endTime: string): Date | null {
  const parsed = new Date(`${endTime.trim()}Z`);
  const ms = parsed.getTime();
  if (
    Number.isNaN(ms) ||
    ms < MIN_PLAYED_AT_MS ||
    ms > Date.now() + MAX_FUTURE_SKEW_MS
  ) {
    return null;
  }
  return parsed;
}

export class PrivacyImporter implements HistoryImporter<"privacy"> {
  private id: string;

  private userId: string;

  private elements: PrivacyItem[] | null;

  private currentItem: number;

  private spotifyApi: SpotifyAPI;

  constructor(user: User) {
    this.id = "";
    this.userId = user._id.toString();
    this.elements = null;
    this.currentItem = 0;
    this.spotifyApi = new SpotifyAPI(this.userId);
  }

  search = async (track: string, artist: string) => {
    // retryImportLookup, not retryPromise: 429 / queue deadline / other
    // 4xx fail fast (import marked failure, resumable later) instead of
    // retrying inline 10 x 30s against a rate limit.
    const res = await retryImportLookup(
      () => this.spotifyApi.search(track, artist),
      10,
      30,
    );
    return res;
  };

  storeItems = async (userId: string, items: RecentlyPlayedTrack[]) => {
    // Search results are full payloads: merge any track that is still
    // a synthetic file-first placeholder, no extra Spotify call.
    await mergeSyntheticTracksFromPayload(items.map((it) => it.track)).catch(
      (error) =>
        logger.error(
          "Synthetic-track payload merge failed; enrichment worker will retry",
          error,
        ),
    );
    const owner = await getUserFromField(
      "_id",
      new Types.ObjectId(this.userId),
      false,
    ).catch(() => null);
    const blacklistedArtists = new Set(
      owner?.settings?.blacklistedArtists ?? [],
    );
    const { tracks, albums, artists } = await getTracksAlbumsArtists(
      userId,
      items.map((it) => it.track),
    );
    await storeTrackAlbumArtist({ tracks, albums, artists });
    const finalInfos: Omit<Infos, "owner">[] = [];
    // One batched dedup query for the whole batch instead of one
    // getCloseTrackId query per item.
    const duplicates = await getCloseTrackIds(
      this.userId.toString(),
      items.map((item) => ({
        trackId: item.track.id,
        date: new Date(item.played_at),
      })),
      60,
    );
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const date = new Date(item.played_at);
      const duplicate = duplicates[i];
      const currentImportDuplicate = finalInfos.find(
        (e) =>
          e.id === item.track.id &&
          Math.abs(e.played_at.getTime() - date.getTime()) < 60 * 1000,
      );
      if (duplicate || currentImportDuplicate) {
        logger.info(
          `${item.track.name} - ${item.track.artists[0]?.name} was duplicate`,
        );
        continue;
      }
      const [primaryArtist] = item.track.artists;
      if (!primaryArtist) {
        continue;
      }
      finalInfos.push({
        played_at: date,
        id: item.track.id,
        primaryArtistId: primaryArtist.id,
        albumId: item.track.album.id,
        artistIds: item.track.artists.map((e) => e.id),
        durationMs: item.track.duration_ms,
        ...(blacklistedArtists.has(primaryArtist.id)
          ? { blacklistedBy: "artist" as const }
          : {}),
      });
    }
    // Store the plays BEFORE advancing the resume point: if storing
    // throws (or the process dies between the two), current stays put
    // and resume reprocesses this batch; dedup drops anything that did
    // land. The old order could skip this batch forever.
    await addTrackIdsToUser(this.userId.toString(), finalInfos);
    // firstListenedAt from ALL items in the batch, accepted and
    // duplicates alike, before advancing the resume point (see
    // full_privacy): an all-duplicate resume batch must still repair
    // it. Dates were validated per-row in run().
    const itemTimes = items
      .map((item) => new Date(item.played_at).getTime())
      .filter((ms) => Number.isFinite(ms));
    if (itemTimes.length > 0) {
      await storeFirstListenedAtIfLess(
        this.userId,
        new Date(Math.min(...itemTimes)),
      );
    }
    await setImporterStateCurrent(this.id, this.currentItem + 1);
  };

  initWithJSONContent = async (content: unknown[]) => {
    // Per-row safeParse: one corrupt row does not fail the whole file.
    const elements: PrivacyItem[] = [];
    let invalid = 0;
    for (const row of content) {
      const value = privacyRowSchema.safeParse(row);
      if (value.success) {
        elements.push(value.data);
      } else {
        invalid += 1;
      }
    }
    if (invalid > 0) {
      logger.warn(
        `Privacy import: skipped ${invalid} invalid row(s) of ${content.length}`,
      );
    }
    if (content.length > 0 && elements.length === 0) {
      logger.error("Privacy import: no valid rows at all — wrong file type?");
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
        throw new Error("Privacy history file is not a JSON array of plays");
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
    existingState: PrivacyImporterState | null,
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

  trySearching = async (
    artistName: string,
    trackName: string,
  ): Promise<SpotifyTrackCacheItem> => {
    let found = await this.search(
      removeDiacritics(trackName),
      removeDiacritics(artistName),
    );
    if (!found) {
      found = await this.search(
        removeDiacritics(beforeParenthesis(trackName)),
        removeDiacritics(beforeParenthesis(artistName)),
      );
    }
    if (!found) {
      return { exists: false };
    }
    return { exists: true, track: found };
  };

  run = async (id: string) => {
    this.id = id;
    let items: RecentlyPlayedTrack[] = [];
    if (!this.elements) {
      return false;
    }
    for (let i = this.currentItem; i < this.elements.length; i += 1) {
      this.currentItem = i;
      const content = this.elements[i]!;
      const playedAt = parsePrivacyEndTime(content.endTime);
      if (!playedAt || !Number.isFinite(content.msPlayed)) {
        logger.warn(
          `Privacy import: skipping row with corrupt endTime/msPlayed (${content.endTime}, ${content.msPlayed}) for ${content.trackName} - ${content.artistName}`,
        );
        continue;
      }
      if (content.msPlayed < 30 * 1000) {
        // If track was played for less than 30 seconds
        logger.info(
          `Track ${content.trackName} - ${
            content.artistName
          } was passed, only listened for ${Math.floor(
            content.msPlayed / 1000,
          )} seconds`,
        );
        continue;
      }
      let item = getFromCache(
        this.userId.toString(),
        content.trackName,
        content.artistName,
      );
      if (!item) {
        item = await this.trySearching(content.artistName, content.trackName);
        setToCache(
          this.userId.toString(),
          content.trackName,
          content.artistName,
          item,
        );
        if (!item.exists) {
          logger.warn(
            `${content.trackName} by ${content.artistName} was not found by search`,
          );
          continue;
        }
      }
      if (!item.exists) {
        continue;
      }
      logger.info(
        `Adding ${item.track.name} - ${item.track.artists[0]?.name} from data (${i}/${this.elements.length})`,
      );
      items.push({ track: item.track, played_at: playedAt.toISOString() });
      if (items.length >= 20) {
        await this.storeItems(this.userId, items);
        items = [];
      }
    }
    if (items.length > 0) {
      await this.storeItems(this.userId, items);
      items = [];
    }
    return true;
  };

  cleanup = async (filePaths: string[]) => {
    // Idempotent: rm force + per-file catch.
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
