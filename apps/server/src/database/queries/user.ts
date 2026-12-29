import { Types } from "mongoose";

import { NoResult } from "../../tools/errors/Database";
import {
  AlbumModel,
  ArtistModel,
  InfosModel,
  TrackModel,
  UserModel,
} from "../Models";
import { Infos } from "../schemas/info";
import { User } from "../schemas/user";

export const getUserFromField = async <F extends keyof User>(
  field: F,
  value: User[F],
  includeTokens: boolean,
  crash = true,
) => {
  const user = UserModel.findOne(
    { [field]: value },
    includeTokens ? "-tracks" : "-tracks -accessToken -refreshToken",
  );

  if (!user && crash) {
    throw new NoResult();
  }
  return user;
};

export const getAllUsers = (includeTokens: boolean) =>
  UserModel.find(
    {},
    includeTokens ? "-tracks" : "-tracks -accessToken -refreshToken",
  );

export const createUser = (
  username: string,
  spotifyId: string,
  admin: boolean,
) =>
  UserModel.create({
    username,
    admin,
    spotifyId,
    accessToken: "",
    refreshToken: "",
    expiresIn: 0,
    // Set last timestamp to yesterday so that we already have a pull of tracks
    lastTimestamp: Date.now() - 1000 * 60 * 60 * 24,
    settings: {
      historyLine: false,
      preferredStatsPeriod: "month",
      nbElements: 10,
      metricUsed: "number",
      dateFormat: "default",
    },
  });

export const storeInUser = <F extends keyof User>(
  field: F,
  value: User[F],
  infos: Partial<User>,
) => UserModel.findOneAndUpdate({ [field]: value }, infos, { new: true });

export const storeFirstListenedAtIfLess = async (
  userId: string,
  playedAt: Date,
) => {
  // One conditional update instead of read-then-write (called per
  // import/poll batch). `firstListenedAt: null` also matches a missing
  // field, mirroring the old `!user.firstListenedAt` check.
  await UserModel.findOneAndUpdate(
    {
      _id: new Types.ObjectId(userId),
      $or: [{ firstListenedAt: null }, { firstListenedAt: { $gt: playedAt } }],
    },
    { $set: { firstListenedAt: playedAt } },
  );
};

export const changeSetting = <F extends keyof User>(
  field: F,
  value: User[F],
  infos: Partial<User["settings"]>,
) => {
  const toSet: Record<string, any> = {};
  const toUnset: Record<string, any> = {};
  Object.keys(infos).forEach((key) => {
    const finalValue = infos[key as keyof typeof infos];
    if (finalValue === undefined) {
      toUnset[`settings.${key}`] = 1;
    } else {
      toSet[`settings.${key}`] = finalValue;
    }
  });
  return UserModel.findOneAndUpdate(
    { [field]: value },
    { $set: toSet, $unset: toUnset },
    { new: true },
  );
};

export const addTrackIdsToUser = async (
  id: string,
  infos: Omit<Infos, "owner">[],
) => {
  const realInfos = infos.map((info) => ({
    ...info,
    owner: new Types.ObjectId(id),
  }));
  const infosSaved = await InfosModel.create(realInfos);
  return UserModel.findByIdAndUpdate(id, {
    $push: { tracks: { $each: infosSaved.map((e) => e._id) } },
  });
};

export const getCloseTrackId = async (
  userId: string,
  trackId: string,
  date: Date,
  secondsPlusMinus: number,
) => {
  const startDate = new Date(date.getTime());
  const endDate = new Date(date.getTime());
  startDate.setSeconds(startDate.getSeconds() - secondsPlusMinus);
  endDate.setSeconds(endDate.getSeconds() + secondsPlusMinus);
  return InfosModel.find({
    owner: userId,
    id: trackId,
    played_at: { $gt: startDate, $lt: endDate },
  });
};

/**
 * Batched version of getCloseTrackId for a whole batch of candidate
 * plays: one query instead of one per item (importers, and the poller
 * could adopt it too). Returns, per input item, whether a stored play
 * of the same track exists strictly within +/- secondsPlusMinus,
 * exactly as getCloseTrackId's $gt/$lt window decides.
 */
export const getCloseTrackIds = async (
  userId: string,
  items: { trackId: string; date: Date }[],
  secondsPlusMinus: number,
): Promise<boolean[]> => {
  if (items.length === 0) {
    return [];
  }
  const windowMs = secondsPlusMinus * 1000;
  const times = items.map((item) => item.date.getTime());
  const existing = await InfosModel.find({
    owner: new Types.ObjectId(userId),
    id: { $in: [...new Set(items.map((item) => item.trackId))] },
    played_at: {
      $gt: new Date(Math.min(...times) - windowMs),
      $lt: new Date(Math.max(...times) + windowMs),
    },
  })
    .select("id played_at")
    .lean();
  const byTrack = new Map<string, number[]>();
  for (const info of existing) {
    const list = byTrack.get(info.id) ?? [];
    list.push(new Date(info.played_at).getTime());
    byTrack.set(info.id, list);
  }
  return items.map((item) =>
    (byTrack.get(item.trackId) ?? []).some(
      (playedAt) =>
        playedAt > item.date.getTime() - windowMs &&
        playedAt < item.date.getTime() + windowMs,
    ),
  );
};

export const getUserInfoCount = async (userId: string) => {
  return InfosModel.countDocuments({ owner: new Types.ObjectId(userId) });
};

export const getPossibleDuplicates = async (
  userId: string,
  secondsPlusMinus: number,
  count: number,
  offset: number,
) => {
  return InfosModel.aggregate([
    { $match: { owner: new Types.ObjectId(userId) } },
    { $sort: { played_at: 1 } },
    { $skip: offset },
    { $limit: count },
    { $group: { _id: "$id", infos: { $push: "$$ROOT" } } },
    {
      $addFields: {
        a: {
          $reduce: {
            input: "$infos",
            initialValue: { duplicates: [] },
            in: {
              last: "$$this",
              duplicates: {
                $concatArrays: [
                  "$$value.duplicates",
                  {
                    $cond: {
                      if: {
                        $and: [
                          { $gt: ["$$value.last.played_at", null] },
                          {
                            $lt: [
                              {
                                $subtract: [
                                  "$$this.played_at",
                                  "$$value.last.played_at",
                                ],
                              },
                              secondsPlusMinus * 1000,
                            ],
                          },
                        ],
                      },
                      then: [
                        [
                          "$$value.last",
                          "$$this",
                          {
                            $subtract: [
                              "$$this.played_at",
                              "$$value.last.played_at",
                            ],
                          },
                        ],
                      ],
                      else: [],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    },
    {
      $project: {
        duplicates: "$a.duplicates",
        hasDuplicates: {
          $cond: [{ $gt: [{ $size: "$a.duplicates" }, 0] }, true, false],
        },
      },
    },
    { $match: { hasDuplicates: true } },
  ]);
};

export const getSongs = async (
  userId: string,
  offset: number,
  number: number,
  inter?: { start: Date; end: Date },
) => {
  const match = {
    owner: new Types.ObjectId(userId),
    ...(inter ? { played_at: { $gt: inter.start, $lt: inter.end } } : {}),
    blacklistedBy: { $exists: false },
  };
  // The old pipeline $lookup+$unwind-ed the track for EVERY matching
  // play before $skip/$limit, so e.g. now-playing's getSongs(0, 1)
  // joined the whole history. Instead, walk newest-first in batches
  // (served by the owner+played_at index) collecting the first
  // offset+number plays whose track document exists -- exactly the
  // rows the $unwind would have kept -- then run the same join
  // pipeline over just those. Orphan plays (missing track) are
  // skipped and backfilled from older plays, as before.
  const wanted = offset + number;
  const chosenIds: Types.ObjectId[] = [];
  const batchSize = Math.max(wanted, 50);
  let cursor = 0;
  while (chosenIds.length < wanted) {
    const batch = await InfosModel.find(match)
      .sort({ played_at: -1 })
      .skip(cursor)
      .limit(batchSize)
      .select("id")
      .lean();
    if (batch.length === 0) {
      break;
    }
    cursor += batch.length;
    const presentTracks = new Set(
      (
        await TrackModel.find({
          id: { $in: [...new Set(batch.map((info) => info.id))] },
        })
          .select("id")
          .lean()
      ).map((track) => track.id),
    );
    for (const info of batch) {
      if (chosenIds.length >= wanted) {
        break;
      }
      if (presentTracks.has(info.id)) {
        chosenIds.push(info._id);
      }
    }
    if (batch.length < batchSize) {
      break;
    }
  }
  if (chosenIds.length === 0) {
    return [];
  }
  return InfosModel.aggregate([
    { $match: { _id: { $in: chosenIds } } },
    { $sort: { played_at: -1 } },
    {
      $lookup: {
        from: "tracks",
        localField: "id",
        foreignField: "id",
        as: "track",
      },
    },
    { $unwind: "$track" },
    { $skip: offset },
    { $limit: number },
    {
      $lookup: {
        from: "albums",
        localField: "track.album",
        foreignField: "id",
        as: "track.full_album",
      },
    },
    {
      $unwind: { path: "$track.full_album", preserveNullAndEmptyArrays: true },
    },
    {
      $lookup: {
        from: "artists",
        localField: "track.artists",
        foreignField: "id",
        as: "track.full_artists",
      },
    },
  ]);
};

export const getUserCount = () => UserModel.countDocuments();
export const getUser = (nb: number) =>
  UserModel.find().sort({ _id: "asc" }).skip(nb).limit(1);

export const deleteAllInfosFromUserId = (userId: string) =>
  InfosModel.deleteMany({ owner: userId });
export const deleteUser = (userId: string) =>
  UserModel.findByIdAndDelete(userId);

export const deleteAllOrphanTracks = async () => {
  const tracks = await TrackModel.aggregate([
    {
      $lookup: {
        as: "infos",
        from: "infos",
        localField: "id",
        foreignField: "id",
      },
    },
    { $match: { $expr: { $eq: [{ $size: "$infos" }, 0] } } },
  ]);

  const tracksToDelete = tracks.map((tr) => tr._id);
  await TrackModel.deleteMany({ _id: { $in: tracksToDelete } });

  const albums = await AlbumModel.aggregate([
    {
      $lookup: {
        as: "tracks",
        from: "tracks",
        localField: "id",
        foreignField: "album",
      },
    },
    { $match: { $expr: { $eq: [{ $size: "$tracks" }, 0] } } },
  ]);

  const albumsToDelete = albums.map((alb) => alb._id);
  await AlbumModel.deleteMany({ _id: { $in: albumsToDelete } });

  const artists = await ArtistModel.aggregate([
    {
      $lookup: {
        as: "albums",
        from: "albums",
        localField: "id",
        foreignField: "artists",
      },
    },
    {
      $lookup: {
        as: "tracks",
        from: "tracks",
        localField: "id",
        foreignField: "artists",
      },
    },
    {
      $match: {
        $expr: {
          $and: [
            { $eq: [{ $size: "$albums" }, 0] },
            { $eq: [{ $size: "$tracks" }, 0] },
          ],
        },
      },
    },
  ]);

  const artistsToDelete = artists.map((art) => art._id);
  await ArtistModel.deleteMany({ _id: { $in: artistsToDelete } });

  return { tracksToDelete, albumsToDelete, artistsToDelete };
};

export const getFirstInfo = async (userId: string) => {
  const infos = await InfosModel.find({ owner: userId })
    .sort({ played_at: "asc" })
    .limit(1);
  return infos[0];
};

export const getAllAdmins = () => UserModel.find({ admin: true });

export const setUserAdmin = (userId: string, admin: boolean) =>
  UserModel.findByIdAndUpdate(userId, { admin });

export const setUserPublicToken = (userId: string, token: string | null) =>
  UserModel.findByIdAndUpdate(userId, { publicToken: token });

export const blacklistArtist = (userId: string, artistId: string) =>
  UserModel.findByIdAndUpdate(userId, {
    $addToSet: { "settings.blacklistedArtists": artistId },
  });

export const unblacklistArtist = (userId: string, artistId: string) =>
  UserModel.findByIdAndUpdate(userId, {
    $pull: { "settings.blacklistedArtists": artistId },
  });

export const deleteInfos = (infoIds: string[]) =>
  InfosModel.deleteMany({
    _id: { $in: infoIds.map((id) => new Types.ObjectId(id)) },
  });

/**
 * The instance's primary user for single-user fork features (Discord
 * recap, public now-playing): the oldest admin, else the oldest user.
 * Tokens are never included.
 */
export const getFirstAdminOrUser = async (): Promise<User | null> => {
  const admin = await UserModel.findOne(
    { admin: true },
    "-tracks -accessToken -refreshToken",
  ).sort({ _id: "asc" });
  if (admin) {
    return admin as unknown as User;
  }
  const first = await UserModel.findOne(
    {},
    "-tracks -accessToken -refreshToken",
  ).sort({ _id: "asc" });
  return (first as unknown as User) ?? null;
};
