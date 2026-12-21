// No real Spotify and no real push: both are injected. The database is the per-process scratch one.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import type { JobContext } from '../../../core/types.js';
import { listSpotifyPlaysSince, spotifyPlayLog, type SpotifyPlay } from '../../../db/store.js';
import { SpotifyLoginError } from '../../../services/spotify-client.js';
import { spotifyPlaysConfig } from '../config.js';
import { runPoll } from './poll.js';

const logs: string[] = [];
const ctx: JobContext = { log: (m) => { logs.push(m); }, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const auth = { refreshToken: 'r', authorizedAt: '2026-12-01T00:00:00.000Z' };
const at = (iso: string) => new Date(iso);
const play = (playedAt: string, trackId = 't1'): SpotifyPlay => ({
  playedAt, trackId, trackName: trackId, artists: [{ id: 'a', name: 'A' }], albumId: 'al', albumName: 'Al',
  albumArtists: [{ id: 'a', name: 'A' }], albumTotalTracks: 10, durationMs: 1,
});
const pushes: string[] = [];
const pushFn = async (title: string) => { pushes.push(title); return { ok: true }; };
const poll = (now: string, plays: SpotifyPlay[] | Error, a: typeof auth | null = auth) => runPoll(ctx, {
  now: at(now), auth: a, pushFn, fetchPlays: async () => { if (plays instanceof Error) throw plays; return plays; },
});

test('before the login it does nothing and does not fail', async () => {
  const r = await poll('2026-12-21T10:00:00Z', new Error('must not be called'), null);
  assert.equal(r.outcome, 'not-connected');
  assert.equal(pushes.length, 0);
});

test('an overlapping poll adds only what is new, including a late offline play', async () => {
  const first = [play('2026-12-21T09:30:00.000Z'), play('2026-12-21T09:00:00.000Z')];
  assert.equal((await poll('2026-12-21T10:00:00Z', first)).added, 2);
  const again = await poll('2026-12-21T11:00:00Z', [play('2026-12-21T10:30:00.000Z'), ...first, play('2026-12-21T08:00:00.000Z', 'offline')]);
  assert.equal(again.added, 2);
  assert.equal(spotifyPlayLog().plays, 4);
  assert.equal(listSpotifyPlaysSince('2026-12-21T00:00:00.000Z')[0].trackId, 'offline');
  assert.deepEqual(listSpotifyPlaysSince('2026-12-21T10:30:00.000Z'), [play('2026-12-21T10:30:00.000Z')]);
});

test('fifty plays all newer than the last poll is reported as a possible gap', async () => {
  logs.length = 0;
  await poll('2026-12-21T13:00:00Z', Array.from({ length: 50 }, (_, i) => play(`2026-12-21T12:${String(i).padStart(2, '0')}:00.000Z`)));
  assert.ok(logs.some((l) => /may be missing/.test(l)));
});

test('one push after three bad hours, not one an hour, and again only after a recovery', async () => {
  pushes.length = 0;
  for (const h of ['14', '15', '16']) await assert.rejects(poll(`2026-12-21T${h}:00:00Z`, new Error('down')));
  assert.equal(pushes.length, 0);
  for (const h of ['17', '18']) await assert.rejects(poll(`2026-12-21T${h}:00:00Z`, new Error('down')));
  assert.deepEqual(pushes, ['Spotify play log has stopped']);
  await poll('2026-12-21T19:00:00Z', []);
  await assert.rejects(poll('2026-12-21T20:00:00Z', new SpotifyLoginError('expired')));
  assert.equal(pushes.length, 2, 'a dead login is reported at once');
});

test('one warning when the login has two weeks left', async () => {
  rmSync(spotifyPlaysConfig.statusFile, { force: true });
  pushes.length = 0;
  await poll('2027-05-10T00:00:00Z', []);
  assert.equal(pushes.length, 0);
  await poll('2027-05-20T00:00:00Z', []);
  await poll('2027-05-20T01:00:00Z', []);
  assert.deepEqual(pushes, ['Spotify login runs out soon']);
});
