// No real MusicBrainz: every request goes to an injected fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchArtistGenres } from './musicbrainz-client.js';

const TENDER = { id: 'sp1', name: 'Tender' };
function fake(routes: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetchFn = (async (u: string | URL | Request) => {
    const url = new URL(String(u));
    const path = url.pathname.replace('/ws/2/', '');
    asked.push(path);
    return (routes[path] ?? (() => new Response('', { status: 404 })))();
  }) as typeof fetch;
  return { fetchFn, asked, sleep: async () => {} };
}
const genres = () => Response.json({ genres: [{ name: 'electronic', count: 1 }, { name: 'indie pop', count: 4 }] });

test('uses the Spotify link, and orders genres by votes', async () => {
  const f = fake({ url: () => Response.json({ relations: [{ artist: { id: 'mb1' } }] }), 'artist/mb1': genres });
  assert.deepEqual(await fetchArtistGenres(TENDER, f), {
    mbid: 'mb1', matchedBy: 'spotify-link', genres: [{ name: 'indie pop', count: 4 }, { name: 'electronic', count: 1 }],
  });
  assert.deepEqual(f.asked, ['url', 'artist/mb1']);
});

test('falls back to the name only when one artist has it', async () => {
  const hit = (id: string, name: string, score = 100) => ({ id, name, score });
  const one = fake({ artist: () => Response.json({ artists: [hit('mb2', 'TENDER'), hit('mb3', 'Tender Trap'), hit('mb4', 'Tender', 60)] }), 'artist/mb2': genres });
  assert.equal((await fetchArtistGenres(TENDER, one)).matchedBy, 'name');
  const two = fake({ artist: () => Response.json({ artists: [hit('mb2', 'Tender'), hit('mb5', 'Tender')] }) });
  assert.deepEqual(await fetchArtistGenres(TENDER, two), { mbid: null, matchedBy: null, genres: [] });
});

test('tries again when busy, then gives up with an error', async () => {
  let n = 0;
  const f = fake({ url: () => (++n < 3 ? new Response('', { status: 503 }) : Response.json({ relations: [{ artist: { id: 'mb1' } }] })), 'artist/mb1': genres });
  assert.equal((await fetchArtistGenres(TENDER, f)).mbid, 'mb1');
  await assert.rejects(fetchArtistGenres(TENDER, fake({ url: () => new Response('', { status: 503 }) })), /503/);
});
