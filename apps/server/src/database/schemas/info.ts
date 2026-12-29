import { Schema, Types } from "mongoose";

export interface Infos {
  owner: Types.ObjectId;
  id: string;
  albumId: string;
  primaryArtistId: string;
  artistIds: string[];
  durationMs: number;
  played_at: Date;
  blacklistedBy?: "artist";
}

export const InfosSchema = new Schema<Infos>(
  {
    owner: { type: Schema.Types.ObjectId, ref: "User" },

    id: { type: String, index: true },
    albumId: { type: String, index: true },
    primaryArtistId: { type: String, index: true },
    // Multikey index: the reconciliation sweep and blacklist/status
    // queries match on artistIds (incl. the ^import1- synthetic
    // prefix); without it those are full collection scans.
    artistIds: { type: [String], index: true },

    durationMs: { type: Number },

    played_at: { type: Date, index: true },
    blacklistedBy: {
      type: [String],
      enum: ["artist"],
      required: false,
      default: undefined,
    },
  },
  { toJSON: { virtuals: true }, toObject: { virtuals: true } },
);

// Compound indexes for the actual query shapes (Mongoose autoIndex
// creates these at startup, same as the single-field `index: true`
// declarations above). `owner` alone was previously unindexed even
// though nearly every query filters by it.
// - owner + played_at range/sort: basicMatch stats/insights ranges,
//   history pagination (getSongs), streaks, sessions, duplicates scan,
//   first-info/count/delete by owner (prefix).
InfosSchema.index({ owner: 1, played_at: -1 });
// - owner + track + played_at range: track page, dedup lookups
//   (getCloseTrackId[s]), grouping by track for one owner.
InfosSchema.index({ owner: 1, id: 1, played_at: -1 });
// - owner + artist/album + played_at: artist/album pages and grouping
//   by primary artist / album for one owner.
InfosSchema.index({ owner: 1, primaryArtistId: 1, played_at: -1 });
InfosSchema.index({ owner: 1, albumId: 1, played_at: -1 });

InfosSchema.virtual("track", {
  ref: "Track",
  localField: "id",
  foreignField: "id",
  justOne: true,
});

InfosSchema.virtual("album", {
  ref: "Album",
  localField: "albumId",
  foreignField: "id",
  justOne: true,
});

InfosSchema.virtual("artist", {
  ref: "Artist",
  localField: "primaryArtistId",
  foreignField: "id",
  justOne: true,
});
