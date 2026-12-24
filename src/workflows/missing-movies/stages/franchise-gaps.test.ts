// A film TMDB could not look up must fail the stage, after the rest are checked. Throws on failure.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JobContext } from '../../../engine/index.js';
import type { TmdbFilmRelease } from '../../../core/home-release.js';
import type { FranchiseGapsFile, TmdbCollectionDetail, TmdbMovieDetail } from '../../movies/types.js';
import { runFranchiseGaps } from './franchise-gaps.js';

const dir = mkdtempSync(join(tmpdir(), 'franchise-gaps-'));
const snapshotFile = join(dir, 'snapshot.json');
const gapsFile = join(dir, 'gaps.json');
writeFileSync(snapshotFile, JSON.stringify({
  movies: [{ title: 'Broken', year: 2000, tmdbId: 1 }, { title: 'Fine', year: 2001, tmdbId: 2 }],
}));

const ctx: JobContext = { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const collection = {
  id: 9, name: 'Fine Collection',
  parts: [{ id: 2, title: 'Fine', release_date: '2001-01-01' }, { id: 3, title: 'Fine 2', release_date: '2003-01-01' }],
} as unknown as TmdbCollectionDetail;
const movie = { belongs_to_collection: { id: 9, name: 'Fine Collection' } } as unknown as TmdbMovieDetail;
const fetchCollection = async (): Promise<TmdbCollectionDetail> => collection;
const fetchAvailability = async (): Promise<TmdbFilmRelease> => ({ 'watch/providers': { results: { US: { flatrate: [{}] } } } });

await assert.rejects(
  () => runFranchiseGaps(ctx, {
    snapshotFile, gapsFile, fetchCollection, fetchAvailability,
    fetchMovie: async (id) => { if (id === 1) throw new Error('TMDB 500'); return movie; },
  }),
  /1\/2 film\(s\).*failed/,
);
assert.equal(JSON.parse(readFileSync(gapsFile, 'utf8')).gaps.length, 1, 'the other film was still checked and saved');
console.log('  ✓ one failed film lookup among several fails the stage, after the rest are checked');

await runFranchiseGaps(ctx, { snapshotFile, gapsFile, fetchCollection, fetchAvailability, fetchMovie: async () => movie });
console.log('  ✓ a clean run passes');

// A film that is only in cinemas is left out; one that cannot be checked fails the stage.
const trilogy = {
  id: 9, name: 'Fine Collection',
  parts: [2, 3, 4, 5].map((id) => ({ id, title: `Fine ${id}`, release_date: '2003-01-01' })),
} as unknown as TmdbCollectionDetail;
const run = (failing: number | null) => runFranchiseGaps(ctx, {
  snapshotFile, gapsFile, fetchMovie: async () => movie, fetchCollection: async () => trilogy,
  fetchAvailability: async (id) => {
    if (id === failing) throw new Error('TMDB 500');
    return id === 4 ? { release_dates: { results: [{ release_dates: [{ type: 3, release_date: '2003-01-01T00:00:00.000Z' }] }] } } : fetchAvailability();
  },
});
const saved = (): FranchiseGapsFile => JSON.parse(readFileSync(gapsFile, 'utf8'));

await run(null);
assert.deepEqual(saved().gaps.map((g) => g.tmdbId), [3, 5]);
assert.deepEqual(saved().notOutAtHome?.map((g) => g.tmdbId), [4]);
console.log('  ✓ a film only in cinemas is left out of the gaps');

await assert.rejects(() => run(3), /1 missing film\(s\) could not be checked/);
assert.deepEqual(saved().gaps.map((g) => g.tmdbId), [5], 'the other films were still checked and saved');
console.log('  ✓ a film whose home release cannot be checked fails the stage, after the rest are checked');
