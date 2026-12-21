import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { push } from '../../../core/notifier.js';
import { readJsonFile, writeJsonFile, type JobContext } from '../../../engine/index.js';
import { readPollStatus, type PollStatus } from '../../spotify-plays/stages/poll.js';
import { spotifyWatchConfig as cfg } from '../config.js';

export interface WatchResult { state: 'not-connected' | 'ok' | 'late'; lastGoodPollAt: string | null; problem: string | null }

/** The last good poll that was found to be late, and whether the owner knows. A newer good poll makes it void. */
interface State { lateSince: string | null; told: boolean }

export interface WatchOptions { now?: Date; status?: PollStatus; pushFn?: typeof push }

export async function runWatch(ctx: JobContext, o: WatchOptions = {}): Promise<WatchResult> {
  const now = o.now ?? new Date();
  const status = o.status ?? readPollStatus();
  const last = status.lastGoodPollAt;
  const problem = status.problem?.what ?? null;
  if (!last) {
    ctx.log('Spotify has never been polled, so there is nothing to watch yet');
    return { state: 'not-connected', lastGoodPollAt: null, problem };
  }
  const hours = (now.getTime() - Date.parse(last)) / 3_600_000;
  ctx.log(`the last good poll was at ${last}, ${hours.toFixed(1)} hours ago${problem ? `; the latest one failed: ${problem}` : ''}`);
  if (hours * 3_600_000 <= cfg.lateAfterMs) return { state: 'ok', lastGoodPollAt: last, problem };

  const state = readJsonFile<State>(cfg.stateFile, { lateSince: null, told: false });
  const save = (s: State) => { mkdirSync(dirname(cfg.stateFile), { recursive: true }); writeJsonFile(cfg.stateFile, s); };
  if (state.lateSince !== last) {
    // After the Mac has been asleep every poll looks late until the next one runs, so wait for it.
    ctx.log('that is late: a push follows if it is still so at the next check', 'warn');
    save({ lateSince: last, told: false });
  } else if (state.told || status.problem?.told) {
    ctx.log('still late, and you have already been told', 'warn');
  } else {
    const res = await (o.pushFn ?? push)(
      'Spotify play log has stopped',
      `No good poll for ${Math.floor(hours)} hours. ${problem ? `The last error: ${problem}` : 'The spotify-plays workflow has not been running: check that it is switched on.'}`,
      { job: 'spotify-watch', priority: 'high', tags: 'warning' });
    if (res.ok) save({ lateSince: last, told: true });
    else ctx.log(`could not send the push: ${res.error}`, 'warn');
  }
  return { state: 'late', lastGoodPollAt: last, problem };
}
