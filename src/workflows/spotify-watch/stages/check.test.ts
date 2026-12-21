// No real push: it is injected, and so is what the poll recorded.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../../core/types.js';
import type { PollStatus } from '../../spotify-plays/stages/poll.js';
import { runWatch } from './check.js';

const ctx: JobContext = { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const pushes: string[] = [];
let pushOk = true;
const pushFn = async (_title: string, body: string) => { pushes.push(body); return { ok: pushOk }; };
const watch = (now: string, lastGoodPollAt: string | null, problem: PollStatus['problem'] = null) =>
  runWatch(ctx, { now: new Date(`2026-12-21T${now}:00Z`), status: { lastGoodPollAt, problem, warnedLogin: null }, pushFn });
const T10 = '2026-12-21T10:20:00.000Z';

test('says nothing before the first login or while polls succeed', async () => {
  assert.equal((await watch('10:50', null)).state, 'not-connected');
  assert.equal((await watch('11:50', T10)).state, 'ok');
  assert.equal(pushes.length, 0);
});

test('a poll that has stopped is told once, at the second late check', async () => {
  assert.equal((await watch('12:50', T10)).state, 'late');
  assert.equal(pushes.length, 0, 'the first late check may only mean the Mac was asleep');
  pushOk = false;
  await watch('13:50', T10);
  pushOk = true;
  await watch('14:50', T10);
  await watch('15:50', T10);
  assert.equal(pushes.length, 2, 'one that did not go out, one that did');
  assert.match(pushes[1], /has not been running/);
});

test('after a recovery a new stop is told again, with the last error', async () => {
  pushes.length = 0;
  const T16 = '2026-12-21T16:20:00.000Z';
  const down = { what: 'HTTP 500', since: '2026-12-21T17:20:00.000Z', told: false };
  await watch('18:50', T16, down);
  await watch('19:50', T16, down);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0], /HTTP 500/);
});

test('waking from sleep, and a problem the poll has already told, send nothing', async () => {
  pushes.length = 0;
  const T19 = '2026-12-21T19:20:00.000Z';
  await watch('22:50', T19);
  assert.equal((await watch('23:50', '2026-12-21T23:20:00.000Z')).state, 'ok');
  const T20 = '2026-12-21T20:20:00.000Z';
  const login = { what: 'expired', since: T20, told: true };
  await watch('22:50', T20, login);
  await watch('23:50', T20, login);
  assert.equal(pushes.length, 0);
});
