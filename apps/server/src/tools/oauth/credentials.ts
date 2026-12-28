import { get } from "../env";

export const credentials = {
  spotify: {
    public: get("SPOTIFY_PUBLIC"),
    secret: get("SPOTIFY_SECRET"),
    scopes: [
      "user-read-private",
      "user-read-email",
      "user-read-recently-played",
      // Fork feature: live now-playing. Existing logins keep working for
      // everything else, but the user must log out/in once to grant this
      // scope; until then now-playing falls back to last played from the DB.
      "user-read-currently-playing",
      "user-modify-playback-state",
      "playlist-modify-private",
      "playlist-modify-public",
    ].join(" "),
    redirectUri: `${get("API_ENDPOINT")}/oauth/spotify/callback`,
  },
};
