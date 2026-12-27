import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../../engine/index.js';
import { collectionSuggestions } from '../contracts.js';
import type { LibraryFile, TmdbFilm } from '../types.js';
import { runMatch } from './match.js';

const ctx = (): JobContext => ({ log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true });
const f = (n: number, title: string, tmdbId: number | null = n) => ({ ratingKey: String(n), title, year: 2000 + n, tmdbId, directors: [] });
const library: LibraryFile = {
  generatedAt: '', section: '4',
  films: [f(1, 'Predator'), f(2, 'Prey'), f(3, 'Badlands'), f(4, 'Lost Film', null)],
  collections: [{ ratingKey: '9', title: 'Hunters', films: ['1', '2'] }, { ratingKey: '10', title: 'Ganzable', films: ['1'] }],
};
const series: TmdbFilm = { belongs_to_collection: { id: 1, name: 'Predator Collection' } };

test('match: writes each suggestion with its reason, and says what it left out', async () => {
  const v = await runMatch(ctx(), library, { rules: { Ganzable: { handPicked: true }, Gone: {} }, fetchFilm: async () => series });
  assert.deepEqual(v.suggestions, [{ collectionKey: '9', collection: 'Hunters', tmdbId: 3, title: 'Badlands', year: 2003, reason: 'same series as Predator and Prey' }]);
  assert.deepEqual([v.collectionsChecked, v.filmsChecked, v.filmsWithoutTmdb, v.unmatchedRules], [1, 3, ['Lost Film'], ['Gone']]);
  assert.equal(collectionSuggestions.check(v).ok, true);
});

test('match: a film TMDB no longer has is noted; any other failed lookup fails the stage', async () => {
  const v = await runMatch(ctx(), library, { rules: {}, fetchFilm: async (id) => { if (id === 2) throw new Error('TMDB HTTP 404 for /movie/2'); return series; } });
  assert.deepEqual(v.filmsWithoutTmdb, ['Lost Film', 'Prey']);
  await assert.rejects(() => runMatch(ctx(), library, { rules: {}, fetchFilm: async (id) => { if (id === 2) throw new Error('TMDB HTTP 500 for /movie/404'); return series; } }), /1 film\(s\) could not be looked up.*Prey/);
});
