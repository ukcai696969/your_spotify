import { spotifyHttpClientFactory } from "../apis/queuedHttpClient.providers";
import { QueuedHttpClient } from "../apis/queueHttpClient";
import { generateRandomString } from "../crypto";
import { credentials } from "./credentials";

/**
 * A token-endpoint failure, typed with its HTTP status (0 for a
 * network/timeout failure where no response arrived) and Spotify's
 * OAuth error code when present. Callers must classify from these
 * fields, never from the message: only invalid_grant / 400 / 401 mean
 * the stored refresh token is dead; 429 / 5xx / network are transient
 * and must not be treated as a dead credential.
 */
export class SpotifyTokenEndpointError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly retryAfterMs?: number;

  constructor(options: {
    status: number;
    code?: string;
    retryAfterMs?: number;
    message: string;
  }) {
    super(options.message);
    this.name = "SpotifyTokenEndpointError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface Provider {
  getRedirect(): Promise<{ url: string; state: string }>;
  exchangeCode(
    code: string,
    state: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number }>;
  refresh(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string; expiresIn: number }>;
  getHttpClient(accessToken: string): QueuedHttpClient;
}

export class Spotify implements Provider {
  private readonly client = spotifyHttpClientFactory.createClient({});

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly scopes: string,
    private readonly redirectUri: string,
  ) {}

  async getRedirect() {
    const authorizeUrl = new URL("https://accounts.spotify.com/authorize");
    const state = generateRandomString(32);

    authorizeUrl.searchParams.append("client_id", this.clientId);
    authorizeUrl.searchParams.append("response_type", "code");
    authorizeUrl.searchParams.append("redirect_uri", this.redirectUri);
    authorizeUrl.searchParams.append("state", state);
    authorizeUrl.searchParams.append("scope", this.scopes);

    return { url: authorizeUrl.toString(), state };
  }

  // Token calls bypass the shared queued HTTP client: that queue is serial
  // and shared with the polling loop, so a login could wait behind poll
  // retries (429 sleeps) and appear stuck on the login page. Spotify also
  // expects these parameters form-encoded in the body, not the query.
  private async tokenRequest(params: Record<string, string>) {
    let response: Response;
    try {
      response = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(
            `${this.clientId}:${this.clientSecret}`,
          ).toString("base64")}`,
        },
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      // No response at all (network down, DNS, timeout): transient,
      // status 0. Never evidence the refresh token is dead.
      throw new SpotifyTokenEndpointError({
        status: 0,
        code: "network",
        message: `Spotify token request failed before a response: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
    const data = (await response.json().catch(() => ({}))) as Record<
      string,
      any
    >;
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      const retryAfterSeconds = retryAfter ? Number(retryAfter) : NaN;
      throw new SpotifyTokenEndpointError({
        status: response.status,
        code: typeof data.error === "string" ? data.error : undefined,
        retryAfterMs: Number.isFinite(retryAfterSeconds)
          ? Math.max(0, retryAfterSeconds * 1000)
          : undefined,
        message: `Spotify token request failed: ${response.status} ${JSON.stringify(data).slice(0, 300)}`,
      });
    }
    return data;
  }

  async exchangeCode(code: string, state: string) {
    const data = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      state,
    });

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresIn: Date.now() + data.expires_in * 1000,
    };
  }

  async refresh(refresh: string) {
    const data = await this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: refresh,
    });
    if (!data.access_token) {
      // A 200 with no access token is a malformed/transient response,
      // not proof the refresh token is dead.
      throw new SpotifyTokenEndpointError({
        status: 200,
        code: "invalid_response",
        message: "Spotify token refresh returned no access token",
      });
    }

    return {
      accessToken: data.access_token as string,
      // Spotify may rotate the refresh token on refresh and return a new
      // one; discarding it leaves the old (eventually invalid) token stored
      // and refresh starts failing permanently with invalid_grant.
      ...(data.refresh_token
        ? { refreshToken: data.refresh_token as string }
        : {}),
      expiresIn: Date.now() + data.expires_in * 1000,
    };
  }

  getHttpClient(accessToken: string) {
    return spotifyHttpClientFactory.createClient({
      Authorization: `Bearer ${accessToken}`,
    });
  }
}

export const spotifyProvider = new Spotify(
  credentials.spotify.public,
  credentials.spotify.secret,
  credentials.spotify.scopes,
  credentials.spotify.redirectUri,
);
