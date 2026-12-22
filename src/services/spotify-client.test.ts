// No real Spotify: every request goes to an injected fetch.
import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import {
  SpotifyLoginError, SpotifyRateLimitError, completeSpotifyLogin, fetchAlbums, fetchRecentPlays, loadSpotifyAuth, saveSpotifyAuth, spotifyCredentials,
} from './spotify-client.js';

const authFile = join(tmpdir(), `lj-spotify-client-${process.pid}.json`);
process.env.SPOTIFY_CLIENT_ID = 'id';
process.env.SPOTIFY_CLIENT_SECRET = 'secret';
beforeEach(() => { rmSync(authFile, { force: true }); });
process.on('exit', () => rmSync(authFile, { force: true }));

const ITEM = {
  played_at: '2026-12-21T18:00:00Z',
  track: {
    id: 't1', name: 'Movie', duration_ms: 1000, artists: [{ id: 'a1', name: 'Tom Misch', href: 'x' }],
    album: { id: 'al1', name: 'Geography', total_tracks: 13, artists: [{ id: 'a1', name: 'Tom Misch', href: 'x' }] },
  },
};
type Reply = () => Response;
function fake(token: Reply, recent: Reply[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return String(url).includes('/api/token') ? token() : recent.shift()!();
  }) as typeof fetch;
  return { fetchFn, calls };
}
const token = (extra = {}): Reply => () => Response.json({ access_token: 'access', ...extra });
const login = () => saveSpotifyAuth({ refreshToken: 'old', authorizedAt: '2026-12-01T00:00:00.000Z' }, authFile);

test('maps plays, normalises the time, and skips local files', async () => {
  login();
  const local = { ...ITEM, track: { ...ITEM.track, id: null } };
  const fromAlbum = { ...ITEM, context: { type: 'album', uri: 'spotify:album:al1' } };
  const { fetchFn, calls } = fake(token(), [() => Response.json({ items: [ITEM, local, fromAlbum] })]);
  const plays = await fetchRecentPlays({ fetchFn, authFile });
  assert.deepEqual(plays, [{
    playedAt: '2026-12-21T18:00:00.000Z', trackId: 't1', trackName: 'Movie', artists: [{ id: 'a1', name: 'Tom Misch' }],
    albumId: 'al1', albumName: 'Geography', albumArtists: [{ id: 'a1', name: 'Tom Misch' }], albumTotalTracks: 13, durationMs: 1000,
    contextType: null, contextUri: null,
  }, {
    playedAt: '2026-12-21T18:00:00.000Z', trackId: 't1', trackName: 'Movie', artists: [{ id: 'a1', name: 'Tom Misch' }],
    albumId: 'al1', albumName: 'Geography', albumArtists: [{ id: 'a1', name: 'Tom Misch' }], albumTotalTracks: 13, durationMs: 1000,
    contextType: 'album', contextUri: 'spotify:album:al1',
  }]);
  assert.match(calls[1].url, /limit=50/);
  assert.equal((calls[1].init?.headers as Record<string, string>).Authorization, 'Bearer access');
});

test('keeps a replaced refresh token, privately, without extending the login date', async () => {
  login();
  const { fetchFn } = fake(token({ refresh_token: 'new' }), [() => Response.json({ items: [] })]);
  await fetchRecentPlays({ fetchFn, authFile });
  assert.deepEqual(loadSpotifyAuth(authFile), { refreshToken: 'new', authorizedAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(statSync(authFile).mode & 0o777, 0o600);
});

test('waits out a short 429, and gives up on a long one or a used-up quota', async () => {
  login();
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const limited = (after: string, body = {}): Reply => () => Response.json(body, { status: 429, headers: { 'Retry-After': after } });
  const ok = fake(token(), [limited('7'), () => Response.json({ items: [ITEM] })]);
  assert.equal((await fetchRecentPlays({ fetchFn: ok.fetchFn, authFile, sleep })).length, 1);
  assert.deepEqual(waits, [7000]);
  await assert.rejects(fetchRecentPlays({ fetchFn: fake(token(), [limited('4000')]).fetchFn, authFile, sleep }), SpotifyRateLimitError);
  await assert.rejects(fetchRecentPlays({ fetchFn: fake(token(), [limited('1', { error: { reason: 'QUOTA_EXCEEDED' } })]).fetchFn, authFile, sleep }), SpotifyRateLimitError);
  assert.deepEqual(waits, [7000]);
});

test('an expired login and a missing one both say to log in again', async () => {
  await assert.rejects(fetchRecentPlays({ fetchFn: fake(token(), []).fetchFn, authFile }), SpotifyLoginError);
  login();
  const expired = fake(() => Response.json({ error: 'invalid_grant' }, { status: 400 }), []);
  await assert.rejects(fetchRecentPlays({ fetchFn: expired.fetchFn, authFile }), SpotifyLoginError);
});

test('the browser login swaps the code for a saved login', async () => {
  const { fetchFn, calls } = fake(token({ refresh_token: 'first' }), []);
  await completeSpotifyLogin('the-code', new Date('2026-12-22T10:00:00Z'), { fetchFn, authFile });
  const body = calls[0].init?.body as URLSearchParams;
  assert.equal(body.get('code'), 'the-code');
  assert.equal(body.get('redirect_uri'), 'http://127.0.0.1:4799/callback');
  assert.deepEqual(loadSpotifyAuth(authFile), { refreshToken: 'first', authorizedAt: '2026-12-22T10:00:00.000Z' });
});

test('credentials need both values', () => {
  assert.equal(spotifyCredentials({ SPOTIFY_CLIENT_ID: 'x', SPOTIFY_CLIENT_SECRET: ' ' }), null);
});

test('albums: 20 to a request, further track pages followed, and an unknown id kept with no type', async () => {
  login();
  const ids = Array.from({ length: 21 }, (_, i) => `al${i}`);
  const raw = (id: string, next: string | null = null) => ({
    id, name: id, album_type: 'album', total_tracks: 2, artists: [{ id: 'a', name: 'A', href: 'x' }],
    tracks: { items: [{ id: `${id}-1`, name: 'One', disc_number: 1, track_number: 1 }], next },
  });
  const { fetchFn, calls } = fake(token(), [
    () => Response.json({ albums: [raw('al0', 'https://api.spotify.com/v1/albums/al0/tracks?offset=50'), ...ids.slice(1, 19).map((id) => raw(id)), null] }),
    () => Response.json({ items: [{ id: 'al0-2', name: 'Two', disc_number: 2, track_number: 1 }], next: null }),
    () => Response.json({ albums: [raw('al20')] }),
  ]);
  const albums = await fetchAlbums(ids, { fetchFn, authFile });
  assert.deepEqual(calls.filter((c) => !c.url.includes('/api/token')).map((c) => c.url.replace('https://api.spotify.com/v1/', '')),
    [`albums?ids=${ids.slice(0, 20).join(',')}`, 'albums/al0/tracks?offset=50', 'albums?ids=al20']);
  assert.deepEqual(albums[0].tracks, [{ id: 'al0-1', name: 'One', disc: 1, number: 1 }, { id: 'al0-2', name: 'Two', disc: 2, number: 1 }]);
  assert.deepEqual([albums[19].id, albums[19].albumType, albums[19].tracks], ['al19', null, []]);
  assert.equal(albums.length, 21);
});
