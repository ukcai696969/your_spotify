import { Schema } from "mongoose";

import { SpotifyAlbum } from "./album";
import { SpotifyArtist } from "./artist";

export interface Track {
  album: string;
  artists: string[];
  disc_number: number;
  duration_ms: number;
  explicit: boolean;
  external_urls: any;
  href: string;
  id: string;
  is_local: boolean;
  name: string;
  preview_url: string;
  track_number: number;
  type: string;
  uri: string;
  /**
   * True for a file-first import placeholder: real Spotify id/name from
   * the Extended-history file, synthetic album/artist ids, no Spotify
   * metadata yet. The enrichment worker's queue is exactly the set of
   * tracks with this flag, so it survives restarts. Cleared (unset) when
   * real Spotify metadata is merged in.
   */
  synthetic?: boolean;
  /** Last deferred-enrichment attempt that found no such track (404/400/null). */
  enrichmentAttemptedAt?: Date;
  /** Do not retry enrichment before this time (long-interval retry). */
  enrichmentNextRetryAt?: Date;
  enrichmentAttempts?: number;
}

export type SpotifyTrack = Omit<Track, "artists" | "album"> & {
  artists: SpotifyArtist[];
  album: SpotifyAlbum;
};

export interface RecentlyPlayedTrack {
  played_at: string;
  track: SpotifyTrack;
}

export const TrackSchema = new Schema<Track>(
  {
    album: { type: String, index: true }, // Id of the album
    artists: { type: [String], index: true }, // Ids of artists
    disc_number: Number,
    duration_ms: Number,
    explicit: Boolean,
    external_urls: Object,
    href: String,
    id: { type: String, unique: true },
    is_local: Boolean,
    name: String,
    preview_url: String,
    track_number: Number,
    type: String,
    uri: String,
    synthetic: { type: Boolean },
    enrichmentAttemptedAt: Date,
    enrichmentNextRetryAt: Date,
    enrichmentAttempts: Number,
  },
  { toJSON: { virtuals: true }, toObject: { virtuals: true } },
);

TrackSchema.virtual("full_album", {
  ref: "Album",
  localField: "album",
  foreignField: "id",
  justOne: true,
});

TrackSchema.virtual("full_artists", {
  ref: "Artist",
  localField: "artists",
  foreignField: "id",
  justOne: false,
});

// Enrichment due-queue query: { synthetic: true, enrichmentNextRetryAt
// absent/past } sorted by enrichmentAttemptedAt. One compound index
// serves the filter and the sort instead of scanning every synthetic
// track on each worker pass.
TrackSchema.index({
  synthetic: 1,
  enrichmentNextRetryAt: 1,
  enrichmentAttemptedAt: 1,
});
