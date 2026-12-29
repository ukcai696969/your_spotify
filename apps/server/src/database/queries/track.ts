import { Timesplit } from "../../tools/types";
import { InfosModel, TrackModel } from "../Models";
import { User } from "../schemas/user";
import { diacriticInsensitiveRegex } from "./searchRegex";
import { getGroupByDateProjection, getGroupingByTimeSplit } from "./statsTools";

export const getTracks = (tracksId: string[]) =>
  TrackModel.find({ id: { $in: tracksId } });

/**
 * Search tracks by name. A still-synthetic track (file-first import,
 * not yet enriched) is only returned to a viewer who has plays of it;
 * once enriched it is a normal catalogue track for everyone.
 */
export const searchTrack = async (str: string, ownerId?: string) => {
  const results = await TrackModel.find({
    name: { $regex: diacriticInsensitiveRegex(str) },
  })
    .populate("full_album")
    .populate("full_artists");
  const syntheticIds = results
    .filter((track) => track.synthetic)
    .map((track) => track.id);
  if (syntheticIds.length === 0) {
    return results;
  }
  if (!ownerId) {
    return results.filter((track) => !track.synthetic);
  }
  const owned = new Set(
    await InfosModel.distinct("id", {
      owner: ownerId,
      id: { $in: syntheticIds },
    }),
  );
  return results.filter((track) => !track.synthetic || owned.has(track.id));
};

export const getTrackListenedCount = (user: User, trackId: string) =>
  InfosModel.where({ owner: user._id, id: trackId }).countDocuments();

export const getTrackFirstAndLastListened = async (
  user: User,
  trackId: string,
) => {
  const res = await InfosModel.aggregate([
    { $match: { owner: user._id, id: trackId } },
    { $sort: { played_at: 1 } },
    {
      $group: {
        _id: null,
        first: { $first: "$$ROOT" },
        last: { $last: "$$ROOT" },
      },
    },
  ]);
  return res[0];
};

export const bestPeriodOfTrack = async (user: User, trackId: string) => {
  const res = await InfosModel.aggregate([
    { $match: { owner: user._id, id: trackId } },
    {
      $project: { ...getGroupByDateProjection(user.settings.timezone), id: 1 },
    },
    {
      $group: { _id: null, items: { $push: "$$CURRENT" }, total: { $sum: 1 } },
    },
    { $unwind: "$items" },
    {
      $group: {
        _id: getGroupingByTimeSplit(Timesplit.month, "items"),
        count: { $sum: 1 },
        total: { $last: "$total" },
      },
    },
    { $sort: { count: -1 } },
    { $limit: 2 },
  ]);
  return res;
};

export const getTrackRecentHistory = async (user: User, trackId: string) =>
  InfosModel.find()
    .where({ owner: user._id, id: trackId })
    .limit(10)
    .sort({ played_at: -1 });

export const getTrackBySpotifyId = (id: string) => TrackModel.findOne({ id });

export const checkBlacklistConsistency = () =>
  InfosModel.updateMany(
    { blacklistedBy: { $size: 0 } },
    { $unset: { blacklistedBy: 1 } },
  );

export const unblacklistByArtist = async (userId: string, artistId: string) => {
  const tracks = await TrackModel.find({ "artists.0": artistId });
  const trackIds = tracks.map((t) => t.id);
  await InfosModel.updateMany(
    {
      owner: userId,
      // Track linkage and info linkage can differ mid-enrichment
      // (synthetic vs real ids); match either.
      $or: [{ id: { $in: trackIds } }, { primaryArtistId: artistId }],
      blacklistedBy: { $elemMatch: { $eq: "artist" } },
    },
    { $pull: { blacklistedBy: "artist" } },
  );
  await InfosModel.updateMany(
    { owner: userId, blacklistedBy: { $size: 0 } },
    { $unset: { blacklistedBy: 1 } },
  );
};

export const blacklistByArtist = async (userId: string, artistId: string) => {
  const tracks = await TrackModel.find({ "artists.0": artistId });
  const trackIds = tracks.map((t) => t.id);
  return InfosModel.updateMany(
    {
      owner: userId,
      $or: [{ id: { $in: trackIds } }, { primaryArtistId: artistId }],
    },
    { $addToSet: { blacklistedBy: "artist" } },
  );
};
