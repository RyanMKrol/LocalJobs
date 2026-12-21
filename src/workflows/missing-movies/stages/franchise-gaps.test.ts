// A film TMDB could not look up must fail the stage, after the rest are checked. Throws on failure.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JobContext } from '../../../engine/index.js';
import type { TmdbCollectionDetail, TmdbMovieDetail } from '../../movies/types.js';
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

await assert.rejects(
  () => runFranchiseGaps(ctx, {
    snapshotFile, gapsFile, fetchCollection,
    fetchMovie: async (id) => { if (id === 1) throw new Error('TMDB 500'); return movie; },
  }),
  /1\/2 film\(s\).*failed/,
);
assert.equal(JSON.parse(readFileSync(gapsFile, 'utf8')).gaps.length, 1, 'the other film was still checked and saved');
console.log('  ✓ one failed film lookup among several fails the stage, after the rest are checked');

await runFranchiseGaps(ctx, { snapshotFile, gapsFile, fetchCollection, fetchMovie: async () => movie });
console.log('  ✓ a clean run passes');
