import { PipelineStage, Types } from "mongoose";

import { resolveTimezone } from "../../tools/timezone";
import { ResolvedTopPlaylistRange, TopTrackRow } from "../../tools/topPlaylist";
import { InfosModel, TopPlaylistMappingModel } from "../Models";
import { User } from "../schemas/user";
import { getGroupByDateProjection } from "./statsTools";

/**
 * Fetch more ranked rows than the playlist holds so invalid track ids
 * can be skipped without shrinking the playlist below 50 (see
 * selectTopTrackIds). Invalid ids are rare (synthetic import tracks
 * carry real Spotify ids), so 200 is generous headroom.
 */
const RANKED_ROWS_TO_FETCH = 200;

/**
 * Ranked top tracks by play count from the user's stored infos
 * (polled + imported plays alike), most played first. Ties break on
 * total listening time, then track id, so the order is stable between
 * clicks. Blacklisted plays are excluded, matching the other stats.
 */
export async function getTopTracksForRange(
  user: User,
  resolved: ResolvedTopPlaylistRange,
): Promise<TopTrackRow[]> {
  const matchStages: PipelineStage[] = resolved.monthYear
    ? // Specific month: match on the calendar month in the user's
      // timezone, with a coarse played_at bound (+/- 2 days, more than
      // any timezone offset) so the owner+played_at index narrows the
      // scan first. Same pattern as getMonthlyWrapped.
      (() => {
        const { year, month } = resolved.monthYear;
        const dayMs = 24 * 60 * 60 * 1000;
        const projection = getGroupByDateProjection(resolveTimezone(user));
        return [
          {
            $match: {
              owner: user._id,
              blacklistedBy: { $exists: 0 },
              played_at: {
                $gte: new Date(Date.UTC(year, month - 1, 1) - 2 * dayMs),
                $lt: new Date(Date.UTC(year, month, 1) + 2 * dayMs),
              },
            },
          },
          {
            $project: {
              year: projection.year,
              month: projection.month,
              id: 1,
              durationMs: 1,
            },
          },
          { $match: { year, month } },
        ] as PipelineStage[];
      })()
    : [
        {
          $match: {
            owner: user._id,
            blacklistedBy: { $exists: 0 },
            played_at: {
              ...(resolved.start ? { $gt: resolved.start } : {}),
              $lte: resolved.end,
            },
          },
        },
      ];

  const rows = await InfosModel.aggregate([
    ...matchStages,
    {
      $group: {
        _id: "$id",
        count: { $sum: 1 },
        durationMs: { $sum: "$durationMs" },
      },
    },
    { $sort: { count: -1, durationMs: -1, _id: 1 } },
    { $limit: RANKED_ROWS_TO_FETCH },
  ]);
  return rows.map((row: any) => ({
    id: row._id as string,
    count: row.count as number,
  }));
}

export const getTopPlaylistMapping = (
  userId: Types.ObjectId,
  rangeKey: string,
) => TopPlaylistMappingModel.findOne({ owner: userId, rangeKey }).lean();

export async function upsertTopPlaylistMapping(
  userId: Types.ObjectId,
  rangeKey: string,
  playlistId: string,
  name: string,
) {
  const update = () =>
    TopPlaylistMappingModel.findOneAndUpdate(
      { owner: userId, rangeKey },
      { $set: { playlistId, name } },
      { upsert: true, new: true },
    ).lean();
  try {
    return await update();
  } catch (error) {
    // Two concurrent upserts for a not-yet-mapped range can both miss
    // the find and race the insert; the loser gets E11000 on the
    // unique {owner, rangeKey} index. The row exists by then, so one
    // retry lands as a plain update.
    if ((error as { code?: number })?.code === 11000) {
      return update();
    }
    throw error;
  }
}
