// withLockRetry: a chunk that finds the database locked is tried again; anything
// else, or a lock that never clears, is thrown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from '../db/index.js';
import { createWorkflowRun, finishWorkflowRun, markWorkItem, syncJob, syncWorkflow } from '../db/store.js';
import { sweepServiceCache, sweepServiceUsage, sweepUnchangedItems, withLockRetry } from './retention.js';

const locked = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

test('a locked chunk is retried until it goes through', async () => {
  let calls = 0;
  const result = await withLockRetry(() => {
    calls++;
    if (calls < 3) throw locked();
    return 'done';
  }, { waitMs: 1 });
  assert.equal(result, 'done');
  assert.equal(calls, 3);
});

test('a lock that outlasts every retry is thrown', async () => {
  let calls = 0;
  await assert.rejects(() => withLockRetry(() => { calls++; throw locked(); }, { retries: 2, waitMs: 1 }), /database is locked/);
  assert.equal(calls, 3, 'the first try plus two retries');
});

test('any other error is thrown at once', async () => {
  let calls = 0;
  await assert.rejects(() => withLockRetry(() => { calls++; throw new Error('no such table'); }, { waitMs: 1 }), /no such table/);
  assert.equal(calls, 1);
});

test('the three newer sweeps run to the end, and a second pass finds nothing', async () => {
  syncJob({ name: 'sweep-job', run: async () => {} });
  syncWorkflow({ name: 'sweep-wf', jobs: [{ job: 'sweep-job' }] });
  // The newest three runs are always kept, so the first two are the eligible ones.
  for (const daysAgo of [40, 30, 3, 2, 1]) {
    const id = createWorkflowRun('sweep-wf', 'schedule');
    db.prepare("UPDATE workflow_runs SET started_at = datetime('now', ?) WHERE id = ?").run(`-${daysAgo} days`, id);
    markWorkItem('sweep-job', 'a', 'success', { workflowRunId: id });
    finishWorkflowRun(id, 'success');
  }
  db.prepare("INSERT INTO service_usage (service, ts) VALUES ('sweep-svc', datetime('now', '-90 days'))").run();
  db.prepare("INSERT INTO service_cache (service_name, cache_key, response_json, cached_at) VALUES ('sweep-svc', 'k', '{}', '2020-01-01T00:00:00.000Z')").run();
  const lines: string[] = [];
  const log = (m: string) => { lines.push(m); };
  assert.equal(await sweepUnchangedItems(log), 1, 'the first run added the item; only the second old run re-recorded it');
  assert.equal(await sweepServiceUsage(log), 1);
  assert.equal(await sweepServiceCache(log), 1);
  assert.equal(lines.length, 3);
  assert.equal(await sweepUnchangedItems(log) + await sweepServiceUsage(log) + await sweepServiceCache(log), 0);
  assert.equal(lines.length, 3, 'a sweep that removed nothing says nothing');
});
