// No real Spotify and no real push: both are injected. The database is the per-process scratch one.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import type { JobContext } from '../../../core/types.js';
import { listSpotifyAlbums, listSpotifyPlaysSince, saveSpotifyAlbums, spotifyPlayLog, type SpotifyPlay } from '../../../db/store.js';
import { SpotifyLoginError } from '../../../services/spotify-client.js';
import { spotifyPlaysConfig } from '../config.js';
import { readPollStatus, runPoll } from './poll.js';

const logs: string[] = [];
const ctx: JobContext = { log: (m) => { logs.push(m); }, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const auth = { refreshToken: 'r', authorizedAt: '2026-12-01T00:00:00.000Z' };
const at = (iso: string) => new Date(iso);
const play = (playedAt: string, trackId = 't1'): SpotifyPlay => ({
  playedAt, trackId, trackName: trackId, artists: [{ id: 'a', name: 'A' }], albumId: 'al', albumName: 'Al',
  albumArtists: [{ id: 'a', name: 'A' }], albumTotalTracks: 10, durationMs: 1, contextType: null, contextUri: null,
});
const pushes: string[] = [];
let pushOk = true;
const pushFn = async (title: string) => { pushes.push(title); return { ok: pushOk }; };
const looked: string[][] = [];
let albumsFail = false;
const fetchAlbumList = async (ids: string[]) => {
  looked.push(ids);
  if (albumsFail) throw new Error('albums down');
  return ids.map((id) => ({ id, name: id, albumType: 'album', totalTracks: 2, artists: [], tracks: [{ id: 't1', name: 't1', disc: 1, number: 1 }, { id: 't2', name: 't2', disc: 1, number: 2 }] }));
};
const poll = (now: string, plays: SpotifyPlay[] | Error, a: typeof auth | null = auth) => runPoll(ctx, {
  now: at(now), auth: a, pushFn, fetchAlbumList, fetchPlays: async () => { if (plays instanceof Error) throw plays; return plays; },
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

test('the summary line counts what was read, stored and skipped', async () => {
  logs.length = 0;
  await poll('2026-12-21T11:30:00Z', [play('2026-12-21T11:10:00.000Z'), play('2026-12-21T10:30:00.000Z')]);
  assert.equal(logs.at(-1), 'fetched 2 play(s): 1 new stored, 1 already in the log; newest play 2026-12-21T11:10:00.000Z; the log now holds 5');
});

test('no new plays, or an empty list, is not a gap', async () => {
  pushes.length = 0;
  assert.equal((await poll('2026-12-21T11:40:00Z', [play('2026-12-21T11:10:00.000Z')])).gap, null);
  assert.equal((await poll('2026-12-21T11:50:00Z', [])).gap, null);
  assert.equal(pushes.length, 0);
});

test('no overlap with the log is a gap: a warning with its times, and one push, sent again if it did not go out', async () => {
  logs.length = 0; pushes.length = 0; pushOk = false;
  const plays = Array.from({ length: 50 }, (_, i) => play(`2026-12-21T12:${String(i).padStart(2, '0')}:00.000Z`)).reverse();
  const r = await poll('2026-12-21T13:00:00Z', plays);
  assert.deepEqual(r.gap, { from: '2026-12-21T11:10:00.000Z', to: '2026-12-21T12:00:00.000Z' });
  assert.ok(logs.some((l) => /may be missing between 2026-12-21T11:10/.test(l)));
  pushOk = true;
  await poll('2026-12-21T13:20:00Z', plays);
  await poll('2026-12-21T13:30:00Z', plays);
  assert.deepEqual(pushes, ['Some Spotify plays may be missing', 'Some Spotify plays may be missing']);
});

test('a refused login is told at once and once; any other failure is only recorded', async () => {
  pushes.length = 0;
  await assert.rejects(poll('2026-12-21T14:00:00Z', new Error('down')));
  assert.equal(pushes.length, 0);
  assert.equal(readPollStatus().problem?.what, 'down');
  for (const h of ['15', '16']) await assert.rejects(poll(`2026-12-21T${h}:00:00Z`, new SpotifyLoginError('expired')));
  assert.deepEqual(pushes, ['Spotify login has stopped working']);
});

test('a login that goes missing after it has worked is a failure, not a first run', async () => {
  await poll('2026-12-21T17:00:00Z', []);
  pushes.length = 0;
  await assert.rejects(poll('2026-12-21T18:00:00Z', [], null), /spotify:auth/);
  assert.equal(pushes.length, 1);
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

test('each album is looked up once; a failed lookup costs no plays and is tried again', async () => {
  looked.length = 0; albumsFail = true;
  const fresh = { ...play('2027-05-21T00:00:00.000Z'), albumId: 'new-album' };
  const r = await poll('2027-05-21T01:00:00Z', [fresh]);
  assert.equal(r.added, 1);
  assert.deepEqual(looked, [['new-album']], 'the album of the first test was looked up then');
  albumsFail = false;
  await poll('2027-05-21T02:00:00Z', [fresh]);
  await poll('2027-05-21T03:00:00Z', [fresh]);
  assert.deepEqual(looked, [['new-album'], ['new-album']]);
  assert.equal(listSpotifyAlbums().get('new-album')?.tracks.length, 2);
});

test('an album looked up before track positions were kept is looked up once more', async () => {
  saveSpotifyAlbums([{ id: 'old-album', name: 'Old', albumType: 'album', totalTracks: 1, artists: [], tracks: [{ id: 'o1', name: 'o1' }] },
    { id: 'gone-album', name: '', albumType: null, totalTracks: 0, artists: [], tracks: [] }]);
  looked.length = 0;
  const plays = [{ ...play('2027-05-22T00:00:00.000Z'), albumId: 'old-album' }, { ...play('2027-05-22T00:05:00.000Z'), albumId: 'gone-album' }];
  await poll('2027-05-22T01:00:00Z', plays);
  await poll('2027-05-22T02:00:00Z', plays);
  assert.deepEqual(looked, [['old-album']], 'once, and never for an album Spotify no longer has');
});
