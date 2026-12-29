import { Request, Response, Router } from "express";
import { sign } from "jsonwebtoken";
import { z } from "zod";

import {
  createUser,
  getUserCount,
  getUserFromField,
  storeInUser,
} from "../database";
import { getPrivateData } from "../database/queries/privateData";
import { noteUserSpotifyAction } from "../spotify/enrichmentPacing";
import { SpotifyMe } from "../tools/apis/spotifyApi";
import { get, getWithDefault } from "../tools/env";
import { logger } from "../tools/logger";
import {
  logged,
  validate,
  withGlobalPreferences,
  withHttpClient,
} from "../tools/middleware";
import { spotifyProvider } from "../tools/oauth/Provider";
import { GlobalPreferencesRequest, SpotifyRequest } from "../tools/types";

export const router = Router();

function storeTokenInCookie(
  request: Request,
  response: Response,
  token: string,
) {
  response.cookie("token", token, {
    sameSite: "strict",
    httpOnly: true,
    secure: request.secure,
  });
}

const OAUTH_COOKIE_NAME = "oauth";

// Server-side record of issued OAuth states. The state cookie does not
// reliably survive the round trip through Caddy/Spotify in every browser,
// which made login bounce back to /login with a ZodError. The cookie is
// still set as a fallback, but a state we issued in the last 10 minutes
// is accepted either way. States are single-use.
const issuedStates = new Map<string, number>();
const STATE_TTL_MS = 10 * 60 * 1000;
function rememberState(state: string) {
  const now = Date.now();
  for (const [key, expiry] of issuedStates) {
    if (expiry < now) issuedStates.delete(key);
  }
  issuedStates.set(state, now + STATE_TTL_MS);
}
function consumeState(state: string): boolean {
  const expiry = issuedStates.get(state);
  if (!expiry) return false;
  issuedStates.delete(state);
  return expiry > Date.now();
}
const spotifyCallbackOAuthCookie = z.object({ state: z.string() });
type OAuthCookie = z.infer<typeof spotifyCallbackOAuthCookie>;

router.get("/spotify", async (req, res) => {
  // No enrichment user-quiet stamp here: this route is
  // unauthenticated, so anyone could hit it repeatedly and starve
  // enrichment. The callback stamps only after a successful code
  // exchange and /me fetch (a genuine login).
  const isOffline = get("OFFLINE_DEV_ID");
  if (isOffline) {
    const privateData = await getPrivateData();
    if (!privateData?.jwtPrivateKey) {
      throw new Error("No private data found, cannot sign JWT");
    }
    const token = sign({ userId: isOffline }, privateData.jwtPrivateKey, {
      expiresIn: getWithDefault("COOKIE_VALIDITY_MS", "1h") as `${number}`,
    });
    storeTokenInCookie(req, res, token);
    res.status(204).end();
    return;
  }
  const { url, state } = await spotifyProvider.getRedirect();
  rememberState(state);
  const oauthCookie: OAuthCookie = { state };

  res.cookie(OAUTH_COOKIE_NAME, oauthCookie, {
    sameSite: "lax",
    httpOnly: true,
    secure: req.secure,
  });

  res.redirect(url);
});

const spotifyCallback = z.object({ code: z.string(), state: z.string() });

router.get("/spotify/callback", withGlobalPreferences, async (req, res) => {
  const { query, globalPreferences } = req as GlobalPreferencesRequest;
  const { code, state } = validate(query, spotifyCallback);

  try {
    // Accept the state if we issued it recently (server-side record) or
    // if the cookie round-tripped and matches. Express serialises object
    // cookies as "j:{...}" and cookie-parser does not always hand them
    // back as objects, so accept string forms too.
    let cookieState: string | undefined;
    try {
      const rawCookie: unknown = req.cookies[OAUTH_COOKIE_NAME];
      cookieState = spotifyCallbackOAuthCookie.parse(
        typeof rawCookie === "string"
          ? JSON.parse(rawCookie.replace(/^j:/, ""))
          : rawCookie,
      ).state;
    } catch {
      cookieState = undefined;
    }

    if (!consumeState(state) && state !== cookieState) {
      throw new Error("State does not match");
    }

    // No stamp yet: state alone proves nothing — anyone can mint a
    // state via the initiation route (or set a matching cookie) and
    // call back with a garbage code, so stamping here would let
    // unauthenticated hits starve enrichment. Stamp only after the
    // code exchange and /me succeed below. Login itself stays
    // queue-free (direct fetch below).
    logger.info("[oauth] callback: exchanging code");
    const infos = await spotifyProvider.exchangeCode(code, state);
    logger.info("[oauth] callback: code exchanged, fetching /me");

    // Direct fetch, not the shared serial queue: login must never wait
    // behind poller requests or a rate-limit sleep in that queue.
    const meResponse = await fetch("https://api.spotify.com/v1/me", {
      headers: { Authorization: `Bearer ${infos.accessToken}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!meResponse.ok) {
      throw new Error(`Spotify /me failed: ${meResponse.status}`);
    }
    const spotifyMe = (await meResponse.json()) as SpotifyMe;
    // Code exchanged and /me fetched: this is a genuine login, so
    // enrichment yields around it.
    noteUserSpotifyAction();
    logger.info("[oauth] callback: got /me, loading user");
    let user = await getUserFromField("spotifyId", spotifyMe.id, false);
    if (!user) {
      if (!globalPreferences.allowRegistrations) {
        return res.redirect(`${get("CLIENT_ENDPOINT")}/registrations-disabled`);
      }
      const nbUsers = await getUserCount();
      user = await createUser(
        spotifyMe.display_name,
        spotifyMe.id,
        nbUsers === 0,
      );
    }
    logger.info("[oauth] callback: storing tokens");
    await storeInUser("_id", user._id, infos);
    logger.info("[oauth] callback: done, redirecting");
    const privateData = await getPrivateData();
    if (!privateData?.jwtPrivateKey) {
      throw new Error("No private data found, cannot sign JWT");
    }
    const token = sign(
      { userId: user._id.toString() },
      privateData.jwtPrivateKey,
      { expiresIn: getWithDefault("COOKIE_VALIDITY_MS", "1h") as `${number}` },
    );
    storeTokenInCookie(req, res, token);
  } catch (e) {
    logger.error(e);
  } finally {
    res.clearCookie(OAUTH_COOKIE_NAME);
  }
  return res.redirect(get("CLIENT_ENDPOINT"));
});

router.get("/spotify/me", logged, withHttpClient, async (req, res) => {
  const { client } = req as SpotifyRequest;

  console.log("WYTFUDGZJDGHZAKJHDKJZHZDKJHAZJKDHZAJKDHJKAHZ");

  try {
    const me = await client.me();
    res.status(200).send(me);
  } catch (e) {
    logger.error(e);
    res.status(500).send({ code: "SPOTIFY_ERROR" });
  }
});
