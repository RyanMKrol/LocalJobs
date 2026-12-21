// Pure-logic tests for the vault-sync status report — no DB, no filesystem.
import assert from 'node:assert/strict';
import { overallStatus, summariseSource, toIso } from './status.js';

const src = { workflow: 'places', folders: ['Places'] };
const run = (status: string, finished: string | null, started = '2026-12-01 03:00:00') => ({ status, started_at: started, finished_at: finished });

assert.equal(toIso('2026-12-21 07:30:00'), '2026-12-21T07:30:00.000Z', 'SQLite UTC timestamps become ISO');
assert.equal(toIso(null), null);
assert.equal(toIso('nonsense'), null);
console.log('  ✓ toIso converts SQLite datetimes');

assert.deepEqual(summariseSource(src, []).status, 'never');
const partial = summariseSource(src, [
  run('running', null),
  run('partial', '2026-12-21 03:40:00'),
  run('partial', '2026-12-20 03:40:00'),
  run('success', '2026-11-20 03:10:00'),
]);
assert.equal(partial.status, 'partial', 'a run still going is skipped; the latest finished one counts');
assert.equal(partial.last_run_at, '2026-12-21T03:40:00.000Z');
assert.equal(partial.last_success_at, '2026-11-20T03:10:00.000Z');
assert.equal(summariseSource(src, [run('skipped', '2026-12-21 03:01:00')]).status, 'success', 'skipped (nothing to do) is fine');
assert.equal(summariseSource(src, [run('weird', '2026-12-21 03:01:00')]).status, 'failed', 'unknown statuses count as failed');
console.log('  ✓ summariseSource reports the latest finished run and the last success');

const copyOk = { status: 'success' as const, synced: 1, unchanged: 2, failed: 0 };
assert.equal(overallStatus(copyOk, [partial]), 'partial');
assert.equal(overallStatus(copyOk, [summariseSource(src, [run('success', '2026-12-21 03:01:00')])]), 'success');
assert.equal(overallStatus({ ...copyOk, status: 'failed' }, []), 'failed');
console.log('  ✓ overallStatus: failed copy > lagging source > success');

console.log('status.test.ts: ok');
