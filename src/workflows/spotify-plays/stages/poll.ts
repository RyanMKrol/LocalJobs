import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { push } from '../../../core/notifier.js';
import { insertSpotifyPlays, saveSpotifyAlbums, spotifyAlbumsToFetch, spotifyPlayLog, type SpotifyAlbum, type SpotifyPlay } from '../../../db/store.js';
import { readJsonFile, writeJsonFile, type JobContext } from '../../../engine/index.js';
import {
  LOGIN_LIFETIME_MS, RECENT_LIMIT, fetchAlbums, SpotifyLoginError, fetchRecentPlays, loadSpotifyAuth, spotifyCredentials, type SpotifyAuth,
} from '../../../services/spotify-client.js';
import { spotifyPlaysConfig as cfg } from '../config.js';

/** A stretch in which plays may have been missed: after the newest one stored, before the oldest one read. */
export interface PlayGap { from: string; to: string }

export interface PollResult {
  outcome: 'polled' | 'not-connected';
  read: number;
  added: number;
  logSize: number;
  gap: PlayGap | null;
  newPlays: { playedAt: string; track: string; artist: string; album: string }[];
}

/** Kept in data/status.json. The spotify-watch workflow reads it too. */
export interface PollStatus {
  lastGoodPollAt: string | null;
  problem: { what: string; since: string; told: boolean } | null;
  /** The login (by its start time) the owner has been warned is about to run out. */
  warnedLogin: string | null;
  /** Missed plays the owner has not been told about yet: kept until the push goes out. */
  untoldGap?: PlayGap | null;
}

export const readPollStatus = (): PollStatus =>
  readJsonFile<PollStatus>(cfg.statusFile, { lastGoodPollAt: null, problem: null, warnedLogin: null });

const clock = (iso: string) => new Date(iso).toLocaleString('en-GB', {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London',
});

export interface PollOptions {
  now?: Date;
  fetchPlays?: () => Promise<SpotifyPlay[]>;
  fetchAlbumList?: (ids: string[]) => Promise<SpotifyAlbum[]>;
  auth?: SpotifyAuth | null;
  pushFn?: typeof push;
}

export async function runPoll(ctx: JobContext, o: PollOptions = {}): Promise<PollResult> {
  const now = o.now ?? new Date();
  const pushFn = o.pushFn ?? push;
  const auth = o.auth !== undefined ? o.auth : spotifyCredentials() && loadSpotifyAuth();
  const status = readPollStatus();
  if (!auth && !status.lastGoodPollAt) {
    ctx.log('Spotify is not connected yet: put SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env, then run `npm run spotify:auth`. Nothing to do until then.', 'warn');
    return { outcome: 'not-connected', read: 0, added: 0, logSize: spotifyPlayLog().plays, gap: null, newPlays: [] };
  }

  const save = () => { mkdirSync(dirname(cfg.statusFile), { recursive: true }); writeJsonFile(cfg.statusFile, status); };
  const tell = async (title: string, body: string) => {
    const res = await pushFn(title, body, { job: 'spotify-plays', priority: 'high', tags: 'warning' });
    if (!res.ok) ctx.log(`could not send the push "${title}": ${res.error}`, 'warn');
    return res.ok;
  };

  let plays: SpotifyPlay[];
  let added: number;
  let login: SpotifyAuth;
  const before = spotifyPlayLog();
  try {
    // It worked before, so this is a lost login and not a first run.
    if (!auth) throw new SpotifyLoginError('the Spotify login or the app values in .env are missing: check .env, then run `npm run spotify:auth`');
    login = auth;
    // Always the whole list, not "since the last one": plays made offline turn up later with
    // their original, earlier time, and asking only for newer plays would miss them.
    ctx.log(`reading the last ${RECENT_LIMIT} plays from Spotify; the log holds ${before.plays}, newest ${before.last ?? 'none'}`);
    plays = await (o.fetchPlays ?? fetchRecentPlays)();
    added = insertSpotifyPlays(plays);
  } catch (e) {
    const what = e instanceof Error ? e.message : String(e);
    const problem = { what, since: status.problem?.since ?? now.toISOString(), told: status.problem?.told ?? false };
    // Only the owner can fix a login, so say so at once. Anything else may pass by the next hour:
    // spotify-watch tells them if it does not.
    if (!problem.told && e instanceof SpotifyLoginError) {
      problem.told = await tell('Spotify login has stopped working', `No plays are being logged: ${what}`);
    }
    status.problem = problem;
    save();
    throw e;
  }

  const fresh = plays.filter((p) => !before.last || p.playedAt > before.last);
  for (const p of fresh) ctx.log(`  ${p.playedAt}  ${p.artists.map((a) => a.name).join(', ')} - ${p.trackName} (${p.albumName})`);
  // Spotify always returns the latest plays, so a list with nothing already stored in it means the
  // stored ones have dropped off the end, perhaps along with others never seen.
  let gap: PlayGap | null = null;
  if (before.last && plays.length > 0 && added === plays.length) {
    gap = { from: before.last, to: plays.reduce((a, p) => (p.playedAt < a ? p.playedAt : a), plays[0].playedAt) };
    ctx.log(`none of the ${plays.length} plays read was already in the log, so some may be missing between ${gap.from} and ${gap.to}`, 'warn');
    status.untoldGap = { from: status.untoldGap?.from ?? gap.from, to: gap.to };
  }
  if (status.untoldGap && await tell('Some Spotify plays may be missing',
    `Between ${clock(status.untoldGap.from)} and ${clock(status.untoldGap.to)}. Logging is working again, but Spotify only keeps the last ${RECENT_LIMIT} plays, so these cannot be recovered.`)) {
    status.untoldGap = null;
  }

  status.lastGoodPollAt = now.toISOString();
  status.problem = null;
  const left = Date.parse(login.authorizedAt) + LOGIN_LIFETIME_MS - now.getTime();
  if (left <= cfg.loginWarningMs && status.warnedLogin !== login.authorizedAt) {
    const days = Math.max(0, Math.floor(left / 86_400_000));
    if (await tell('Spotify login runs out soon', `About ${days} day(s) left. Run "npm run spotify:auth" in local-jobs to renew it.`)) {
      status.warnedLogin = login.authorizedAt;
    }
  }
  save();

  // Look up each album once, for its type and its whole track list: artist-genres needs both to
  // tell a full listen of an album. A failure here costs no plays, and the next hour tries again.
  const toFetch = spotifyAlbumsToFetch(cfg.albumsPerPoll);
  if (toFetch.length > 0) {
    try {
      const albums = await (o.fetchAlbumList ?? fetchAlbums)(toFetch);
      saveSpotifyAlbums(albums, now);
      for (const a of albums) {
        ctx.log(a.albumType ? `  album details: "${a.name}", ${a.albumType}, ${a.tracks.length} tracks` : `  album details: ${a.id} is no longer on Spotify`);
      }
    } catch (e) {
      ctx.log(`could not look up ${toFetch.length} album(s), trying again next hour: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
  }

  const after = spotifyPlayLog();
  ctx.log(`fetched ${plays.length} play(s): ${added} new stored, ${plays.length - added} already in the log; newest play ${after.last ?? 'none'}; the log now holds ${after.plays}`);
  ctx.progress(100, `${added} new play(s)`);
  return {
    outcome: 'polled', read: plays.length, added, logSize: after.plays, gap,
    newPlays: fresh.map((p) => ({ playedAt: p.playedAt, track: p.trackName, artist: p.artists[0]?.name ?? '', album: p.albumName })),
  };
}
