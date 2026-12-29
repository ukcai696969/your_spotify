import { AlbumModel, InfosModel } from "../Models";
import { User } from "../schemas/user";
import { diacriticInsensitiveRegex } from "./searchRegex";

export const getAlbums = (albumsId: string[]) =>
  AlbumModel.find({ id: { $in: albumsId } });

/**
 * Search albums by name, with the same synthetic-placeholder rule as
 * searchArtist: `import1-album-…` docs only for viewers with plays
 * of them.
 */
export const searchAlbum = async (str: string, ownerId?: string) => {
  const results = await AlbumModel.find({
    name: { $regex: diacriticInsensitiveRegex(str) },
  }).populate("full_artists");
  const syntheticIds = results
    .map((album) => album.id)
    .filter((id) => id.startsWith("import1-"));
  if (syntheticIds.length === 0) {
    return results;
  }
  if (!ownerId) {
    return results.filter((album) => !album.id.startsWith("import1-"));
  }
  const owned = new Set(
    await InfosModel.distinct("albumId", {
      owner: ownerId,
      albumId: { $in: syntheticIds },
    }),
  );
  return results.filter(
    (album) => !album.id.startsWith("import1-") || owned.has(album.id),
  );
};

export const getAlbumInfos = (albumId: string) => [
  {
    $lookup: {
      from: "tracks",
      let: { targetId: "$id" },
      pipeline: [
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ["$album", albumId] },
                { $eq: ["$id", "$$targetId"] },
              ],
            },
          },
        },
        { $project: { trackId: "$id", albumId: "$album" } },
      ],
      as: "albumInfos",
    },
  },
  { $match: { "albumInfos.albumId": { $exists: true } } },
  { $unwind: "$albumInfos" },
];

export const getFirstAndLastListenedAlbum = async (
  user: User,
  albumId: string,
) => {
  const res = await InfosModel.aggregate([
    { $match: { owner: user._id, albumId: albumId } },
    ...getAlbumInfos(albumId),
    { $sort: { played_at: 1 } },
    {
      $group: {
        _id: null,
        first: { $first: "$$ROOT" },
        last: { $last: "$$ROOT" },
      },
    },
    ...["first", "last"]
      .map((e) => [
        {
          $lookup: {
            from: "tracks",
            localField: `${e}.albumInfos.trackId`,
            foreignField: "id",
            as: `${e}.track`,
          },
        },
        { $unwind: `$${e}.track` },
      ])
      .flat(1),
  ]);
  return res[0];
};

export const getAlbumSongs = async (user: User, albumId: string) => {
  const res = await InfosModel.aggregate([
    { $match: { owner: user._id, albumId: albumId } },
    ...getAlbumInfos(albumId),
    { $group: { _id: "$id", count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    {
      $lookup: {
        from: "tracks",
        localField: "_id",
        foreignField: "id",
        as: "track",
      },
    },
    { $unwind: "$track" },
  ]);
  return res;
};
