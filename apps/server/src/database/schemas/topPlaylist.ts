import { Schema, Types } from "mongoose";

/**
 * Which Spotify playlist a user's top-songs playlist for a given range
 * (rangeKey: "lastMonth" | "last6Months" | "allTime" | "month:YYYY-MM")
 * currently is, so re-clicking can offer update-vs-new and updates
 * replace that playlist's tracks instead of piling up duplicates.
 */
export interface TopPlaylistMapping {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  rangeKey: string;
  playlistId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export const TopPlaylistMappingSchema = new Schema<TopPlaylistMapping>(
  {
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    rangeKey: { type: String, required: true },
    playlistId: { type: String, required: true },
    name: { type: String, required: true },
  },
  { timestamps: true },
);

TopPlaylistMappingSchema.index({ owner: 1, rangeKey: 1 }, { unique: true });
