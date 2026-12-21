// The last vault-sync stage: a source that ended badly fails it, which makes the run partial.
import assert from 'node:assert/strict';

import type { SourceState, SyncSource } from '../status.js';
import { newlyBehind, runSourceCheck } from './check-sources.js';

const source = (workflow: string, status: SourceState, lastRunAt: string | null): SyncSource => ({
  workflow, folders: [], status, last_run_at: lastRunAt, last_success_at: null, end_reason: null,
});
const YESTERDAY = '2026-12-20T07:31:00.000Z';
const good = source('perfumes', 'success', '2026-12-21T02:05:00.000Z');
const bad = source('places', 'partial', '2026-12-21T03:40:00.000Z');

const ctx = { log: () => {} };

assert.throws(
  () => runSourceCheck(ctx, { sources: [good, bad], lastCheckedAt: YESTERDAY }),
  /1 of 2 source\(s\) did not finish cleanly: places \(partial\)/,
);
console.log('  ✓ one bad source among several fails the stage and is named');

assert.deepEqual(runSourceCheck(ctx, { sources: [good], lastCheckedAt: YESTERDAY }), { checked: 1, behind: [] });
console.log('  ✓ all sources fine passes');

assert.deepEqual(newlyBehind([source('workouts-sync', 'failed', '2026-12-01T04:00:00.000Z')], YESTERDAY), []);
assert.deepEqual(
  runSourceCheck(ctx, { sources: [source('workouts-sync', 'failed', '2026-12-01T04:00:00.000Z')], lastCheckedAt: YESTERDAY }).behind,
  ['workouts-sync (failed)'],
);
console.log('  ✓ a monthly source that failed weeks ago is listed but not reported again every day');

assert.equal(newlyBehind([bad], null).length, 1, 'no earlier run to compare with: report it');
assert.deepEqual(newlyBehind([source('a', 'never', null), source('b', 'cancelled', '2026-12-21T03:40:00.000Z')], YESTERDAY), []);
console.log('  ✓ a source that never ran, or that the owner cancelled, is not an error');

