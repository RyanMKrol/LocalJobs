// Spotify Web API client: the login tokens and the recently played list. Read-only.
//
// The client id and secret are in .env. The refresh token is NOT: Spotify may replace it on any
// refresh, and the old one then stops working, so it lives in a private file this code can
// rewrite (data/spotify-auth.json, gitignored). `npm run spotify:auth` creates that file.
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ROOT, isTestEnv } from '../config.js';
import { callService } from '../core/services.js';
import type { SpotifyAlbum, SpotifyPlay } from '../db/store.js';
import { readJsonFile, writeJsonFile } from '../engine/fsjson.js';

const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const RECENT_URL = 'https://api.spotify.com/v1/me/player/recently-played?limit=50';
const ALBUMS_URL = 'https://api.spotify.com/v1/albums';
/** The most albums Spotify returns in one request. */
const ALBUMS_PER_REQUEST = 20;
export const SPOTIFY_SCOPE = 'user-read-recently-played';
/** Spotify matches this exactly against the app's settings. "localhost" is not accepted. */
export const SPOTIFY_REDIRECT_URI = 'http://127.0.0.1:4799/callback';
/** A login lasts 180 days from when the owner approved it. Refreshing does not extend it. */
export const LOGIN_LIFETIME_MS = 180 * 86_400_000;
/** The most tracks Spotify returns, and as far back as it goes. */
export const RECENT_LIMIT = 50;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_WAIT_S = 60;
const MAX_TRIES = 3;

export interface SpotifyAuth { refreshToken: string; authorizedAt: string }

/** The saved login no longer works: only a new `npm run spotify:auth` fixes it. */
export class SpotifyLoginError extends Error {}
/** Spotify asked us to stay away for longer than is worth waiting in a run. */
export class SpotifyRateLimitError extends Error {}

export const spotifyAuthFile = (): string =>
  isTestEnv() ? join(tmpdir(), `lj-test-spotify-auth-${process.pid}.json`) : resolve(ROOT, 'data', 'spotify-auth.json');

export function spotifyCredentials(env: NodeJS.ProcessEnv = process.env): { id: string; secret: string } | null {
  const id = env.SPOTIFY_CLIENT_ID?.trim();
  const secret = env.SPOTIFY_CLIENT_SECRET?.trim();
  return id && secret ? { id, secret } : null;
}

export function loadSpotifyAuth(file = spotifyAuthFile()): SpotifyAuth | null {
  return existsSync(file) ? readJsonFile<SpotifyAuth | null>(file, null) : null;
}

export function saveSpotifyAuth(auth: SpotifyAuth, file = spotifyAuthFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const before = process.umask(0o077); // the temp file must never be readable by others either
  try { writeJsonFile(file, auth); } finally { process.umask(before); }
  chmodSync(file, 0o600);
}

interface ClientOptions { fetchFn?: typeof fetch; authFile?: string; sleep?: (ms: number) => Promise<void> }

async function requestToken(body: Record<string, string>, fetchFn: typeof fetch): Promise<{ access_token: string; refresh_token?: string }> {
  const creds = spotifyCredentials();
  if (!creds) throw new Error('SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are not set in .env');
  const res = await fetchFn(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${creds.id}:${creds.secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; error?: string };
  if (json.error === 'invalid_grant') throw new SpotifyLoginError('the Spotify login has expired or was withdrawn: run `npm run spotify:auth` again');
  if (json.error === 'invalid_client') throw new SpotifyLoginError('Spotify does not recognise SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET: check .env');
  if (!res.ok || !json.access_token) throw new Error(`Spotify token request failed: HTTP ${res.status} ${json.error ?? ''}`.trim());
  return { access_token: json.access_token, refresh_token: json.refresh_token };
}

/** The last step of the browser login: swap the one-time code for a login, and save it. */
export async function completeSpotifyLogin(code: string, now: Date, o: ClientOptions = {}): Promise<void> {
  const t = await requestToken(
    { grant_type: 'authorization_code', code, redirect_uri: SPOTIFY_REDIRECT_URI }, o.fetchFn ?? fetch);
  if (!t.refresh_token) throw new Error('Spotify did not return a refresh token');
  saveSpotifyAuth({ refreshToken: t.refresh_token, authorizedAt: now.toISOString() }, o.authFile);
}

async function accessToken(o: ClientOptions): Promise<string> {
  const auth = loadSpotifyAuth(o.authFile);
  if (!auth) throw new SpotifyLoginError('not logged in to Spotify: run `npm run spotify:auth`');
  const t = await requestToken({ grant_type: 'refresh_token', refresh_token: auth.refreshToken }, o.fetchFn ?? fetch);
  if (t.refresh_token && t.refresh_token !== auth.refreshToken) {
    saveSpotifyAuth({ ...auth, refreshToken: t.refresh_token }, o.authFile);
  }
  return t.access_token;
}

interface RawArtist { id: string; name: string }
interface RawPlay {
  played_at: string;
  context?: { type?: string; uri?: string } | null;
  track: {
    id: string; name: string; duration_ms: number; artists: RawArtist[];
    album: { id: string; name: string; total_tracks: number; artists: RawArtist[] };
  };
}
const artists = (a: RawArtist[] | undefined) => (a ?? []).map(({ id, name }) => ({ id, name }));

/** One read from the Web API, waiting out a short Retry-After. `what` names it in errors. */
async function getJson(url: string, token: string, what: string, o: ClientOptions): Promise<unknown> {
  const fetchFn = o.fetchFn ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    const res = await callService('spotify', () => fetchFn(url, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }));
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after') ?? 1);
      const quota = (await res.text()).includes('QUOTA_EXCEEDED');
      if (quota || !(wait <= MAX_WAIT_S) || attempt >= MAX_TRIES) {
        throw new SpotifyRateLimitError(`Spotify asked us to wait ${wait}s${quota ? ' (quota used up)' : ''}`);
      }
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Spotify ${what}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
}

/** The owner's last 50 plays, newest first. Spotify leaves podcasts out. */
export async function fetchRecentPlays(o: ClientOptions = {}): Promise<SpotifyPlay[]> {
  const body = (await getJson(RECENT_URL, await accessToken(o), 'recently played', o)) as { items?: RawPlay[] };
  if (!Array.isArray(body.items)) throw new Error('Spotify recently played: the reply has no items list');
  // Local files have no ids, so they cannot be counted towards an album.
  return body.items.filter((i) => i.track?.id && i.track.album?.id).map((i) => ({
    playedAt: new Date(i.played_at).toISOString(),
    trackId: i.track.id,
    trackName: i.track.name,
    artists: artists(i.track.artists),
    albumId: i.track.album.id,
    albumName: i.track.album.name,
    albumArtists: artists(i.track.album.artists),
    albumTotalTracks: i.track.album.total_tracks ?? 0,
    durationMs: i.track.duration_ms ?? 0,
    contextType: i.context?.type ?? null,
    contextUri: i.context?.uri ?? null,
  }));
}

interface RawAlbum {
  id: string; name: string; album_type: string; total_tracks: number; artists: RawArtist[];
  tracks: { items: { id: string | null; name: string; disc_number?: number; track_number?: number }[]; next: string | null };
}

/**
 * Albums with their whole track lists, 20 to a request, and further pages for an album of more
 * than 50 tracks. An id Spotify no longer knows comes back with no type and no tracks.
 */
export async function fetchAlbums(ids: string[], o: ClientOptions = {}): Promise<SpotifyAlbum[]> {
  if (ids.length === 0) return [];
  const token = await accessToken(o);
  const out: SpotifyAlbum[] = [];
  for (let i = 0; i < ids.length; i += ALBUMS_PER_REQUEST) {
    const batch = ids.slice(i, i + ALBUMS_PER_REQUEST);
    const body = (await getJson(`${ALBUMS_URL}?ids=${batch.join(',')}`, token, 'albums', o)) as { albums?: (RawAlbum | null)[] };
    if (!Array.isArray(body.albums)) throw new Error('Spotify albums: the reply has no albums list');
    for (const [k, id] of batch.entries()) {
      const a = body.albums[k];
      if (!a) { out.push({ id, name: '', albumType: null, totalTracks: 0, artists: [], tracks: [] }); continue; }
      const tracks = [...a.tracks.items];
      for (let next = a.tracks.next; next;) {
        const page = (await getJson(next, token, 'album tracks', o)) as RawAlbum['tracks'];
        tracks.push(...page.items);
        next = page.next;
      }
      out.push({
        id: a.id, name: a.name, albumType: a.album_type ?? null, totalTracks: a.total_tracks ?? tracks.length,
        artists: artists(a.artists), tracks: tracks.map((t) => ({ id: t.id ?? '', name: t.name, disc: t.disc_number, number: t.track_number })),
      });
    }
  }
  return out;
}
