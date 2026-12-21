import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { push } from '../../../core/notifier.js';
import { insertSpotifyPlays, spotifyPlayLog, type SpotifyPlay } from '../../../db/store.js';
import { readJsonFile, writeJsonFile, type JobContext } from '../../../engine/index.js';
import {
  LOGIN_LIFETIME_MS, RECENT_LIMIT, SpotifyLoginError, fetchRecentPlays, loadSpotifyAuth, spotifyCredentials, type SpotifyAuth,
} from '../../../services/spotify-client.js';
import { spotifyPlaysConfig as cfg } from '../config.js';

export interface PollResult {
  outcome: 'polled' | 'not-connected';
  read: number;
  added: number;
  logSize: number;
  newPlays: { playedAt: string; track: string; artist: string; album: string }[];
}

interface Status {
  lastGoodPollAt: string | null;
  problem: { what: string; since: string; told: boolean } | null;
  /** The login (by its start time) the owner has been warned is about to run out. */
  warnedLogin: string | null;
}

export interface PollOptions {
  now?: Date;
  fetchPlays?: () => Promise<SpotifyPlay[]>;
  auth?: SpotifyAuth | null;
  pushFn?: typeof push;
}

export async function runPoll(ctx: JobContext, o: PollOptions = {}): Promise<PollResult> {
  const now = o.now ?? new Date();
  const pushFn = o.pushFn ?? push;
  const auth = o.auth !== undefined ? o.auth : spotifyCredentials() && loadSpotifyAuth();
  if (!auth) {
    ctx.log('Spotify is not connected yet: put SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env, then run `npm run spotify:auth`. Nothing to do until then.', 'warn');
    return { outcome: 'not-connected', read: 0, added: 0, logSize: spotifyPlayLog().plays, newPlays: [] };
  }

  const status = readJsonFile<Status>(cfg.statusFile, { lastGoodPollAt: null, problem: null, warnedLogin: null });
  const save = () => { mkdirSync(dirname(cfg.statusFile), { recursive: true }); writeJsonFile(cfg.statusFile, status); };
  const tell = async (title: string, body: string) => {
    const res = await pushFn(title, body, { job: 'spotify-plays', priority: 'high', tags: 'warning' });
    if (!res.ok) ctx.log(`could not send the push "${title}": ${res.error}`, 'warn');
    return res.ok;
  };

  let plays: SpotifyPlay[];
  let added: number;
  const before = spotifyPlayLog();
  try {
    // Always the whole list, not "since the last one": plays made offline turn up later with
    // their original, earlier time, and asking only for newer plays would miss them.
    ctx.log(`reading the last ${RECENT_LIMIT} plays from Spotify; the log holds ${before.plays}, newest ${before.last ?? 'none'}`);
    plays = await (o.fetchPlays ?? fetchRecentPlays)();
    added = insertSpotifyPlays(plays);
  } catch (e) {
    const what = e instanceof Error ? e.message : String(e);
    const problem = { what, since: status.problem?.since ?? now.toISOString(), told: status.problem?.told ?? false };
    const overdue = now.getTime() - Date.parse(problem.since) >= cfg.tellAfterMs;
    if (!problem.told && (overdue || e instanceof SpotifyLoginError)) problem.told = await tell('Spotify play log has stopped', what);
    status.problem = problem;
    save();
    throw e;
  }

  const fresh = plays.filter((p) => !before.last || p.playedAt > before.last);
  for (const p of fresh) ctx.log(`  ${p.playedAt}  ${p.artists.map((a) => a.name).join(', ')} - ${p.trackName} (${p.albumName})`);
  if (before.last && plays.length === RECENT_LIMIT && fresh.length === RECENT_LIMIT) {
    ctx.log(`all ${RECENT_LIMIT} plays are newer than the last poll, so some in between may be missing`, 'warn');
  }

  status.lastGoodPollAt = now.toISOString();
  status.problem = null;
  const left = Date.parse(auth.authorizedAt) + LOGIN_LIFETIME_MS - now.getTime();
  if (left <= cfg.loginWarningMs && status.warnedLogin !== auth.authorizedAt) {
    const days = Math.max(0, Math.floor(left / 86_400_000));
    if (await tell('Spotify login runs out soon', `About ${days} day(s) left. Run "npm run spotify:auth" in local-jobs to renew it.`)) {
      status.warnedLogin = auth.authorizedAt;
    }
  }
  save();

  const logSize = spotifyPlayLog().plays;
  ctx.log(`read ${plays.length} play(s), added ${added}; the log now holds ${logSize}`);
  ctx.progress(100, `${added} new play(s)`);
  return {
    outcome: 'polled', read: plays.length, added, logSize,
    newPlays: fresh.map((p) => ({ playedAt: p.playedAt, track: p.trackName, artist: p.artists[0]?.name ?? '', album: p.albumName })),
  };
}
