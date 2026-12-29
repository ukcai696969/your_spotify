import { Schema } from "mongoose";

import { SpotifyImage } from "./types";

export interface Artist {
  external_urls: any;
  genres: string[];
  href: string;
  id: string;
  images: SpotifyImage[];
  name: string;
  type: string;
  uri: string;
  /**
   * True when this document is a placeholder awaiting Spotify details:
   * either a synthetic import artist (id `import1-artist-<hash>`, derived
   * from the file's artist name) or a real artist id known only from a
   * simplified track payload (no images/genres yet), queued for the
   * enrichment worker's artists batch.
   */
  synthetic?: boolean;
  enrichmentAttemptedAt?: Date;
  enrichmentNextRetryAt?: Date;
  enrichmentAttempts?: number;
}
export type SpotifyArtist = Artist;

export const ArtistSchema = new Schema<Artist>(
  {
    external_urls: Object,
    genres: [String],
    href: String,
    id: { type: String, unique: true },
    images: [Object],
    name: String,
    type: String,
    uri: String,
    synthetic: { type: Boolean },
    enrichmentAttemptedAt: Date,
    enrichmentNextRetryAt: Date,
    enrichmentAttempts: Number,
  },
  { toJSON: { virtuals: true }, toObject: { virtuals: true } },
);

// Same due-queue shape as tracks (real-id artists awaiting full
// details), plus the synthetic-id prefix exclusion.
ArtistSchema.index({
  synthetic: 1,
  enrichmentNextRetryAt: 1,
  enrichmentAttemptedAt: 1,
});
