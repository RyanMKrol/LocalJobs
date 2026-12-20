// One attempt is counted per run: a stage retried within a run tries its failed
// items again, and those tries must not use up the item's budget.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getWorkItem, isWorkItemDone, markWorkItem, nextItemAttempt } from './store.js';

const JOB = 'attempts-per-run-job';

/** Run `fn` as a stage of the given workflow run (and cycle) would: with the child's environment set. */
function inRun<T>(workflowRunId: string, cycle: number | null, fn: () => T): T {
  const saved = { wf: process.env.LOCALJOBS_WORKFLOW_RUN_ID, cycle: process.env.LOCALJOBS_RUN_CYCLE };
  process.env.LOCALJOBS_WORKFLOW_RUN_ID = workflowRunId;
  if (cycle === null) delete process.env.LOCALJOBS_RUN_CYCLE; else process.env.LOCALJOBS_RUN_CYCLE = String(cycle);
  try {
    return fn();
  } finally {
    if (saved.wf === undefined) delete process.env.LOCALJOBS_WORKFLOW_RUN_ID; else process.env.LOCALJOBS_WORKFLOW_RUN_ID = saved.wf;
    if (saved.cycle === undefined) delete process.env.LOCALJOBS_RUN_CYCLE; else process.env.LOCALJOBS_RUN_CYCLE = saved.cycle;
  }
}

/** What a stage does for an item that fails: ask for the attempt number, record the failure. */
function failOnce(key: string): number {
  const attempts = nextItemAttempt(JOB, key);
  markWorkItem(JOB, key, 'failed', { attempts, detail: { name: key, error: 'boom' } });
  return attempts;
}

test('a stage retried within one run does not use up an item\'s attempts', () => {
  const key = 'place-that-times-out';
  // Night one: the stage fails, and the engine retries it three more times.
  const nightOne = inRun('run-night-1', null, () => [failOnce(key), failOnce(key), failOnce(key), failOnce(key)]);
  assert.deepEqual(nightOne, [1, 1, 1, 1], 'four tries in one run are one attempt');
  assert.equal(getWorkItem(JOB, key)!.attempts, 1);
  assert.equal(isWorkItemDone(JOB, key, 4), false, 'it is not given up after one night');

  // Each later night counts once.
  assert.deepEqual(inRun('run-night-2', null, () => [failOnce(key), failOnce(key)]), [2, 2]);
  assert.deepEqual(inRun('run-night-3', null, () => [failOnce(key)]), [3]);
  assert.equal(isWorkItemDone(JOB, key, 4), false);
  assert.deepEqual(inRun('run-night-4', null, () => [failOnce(key), failOnce(key)]), [4, 4]);
  assert.equal(isWorkItemDone(JOB, key, 4), true, 'given up after four separate runs');
});

test('an item that fails and then succeeds on the retry in the same run records one attempt', () => {
  const key = 'place-with-a-blip';
  inRun('run-blip', null, () => {
    failOnce(key);
    const attempts = nextItemAttempt(JOB, key);
    assert.equal(attempts, 1);
    markWorkItem(JOB, key, 'success', { attempts, detail: { name: key } });
  });
  const row = getWorkItem(JOB, key)!;
  assert.equal(`${row.status}:${row.attempts}`, 'success:1');
});

test('each cycle of a repeat-until-stable run counts as its own attempt', () => {
  const key = 'item-in-cycles';
  assert.deepEqual(inRun('run-cycles', 1, () => [failOnce(key), failOnce(key)]), [1, 1]);
  assert.deepEqual(inRun('run-cycles', 2, () => [failOnce(key), failOnce(key)]), [2, 2]);
  assert.deepEqual(inRun('run-cycles', 3, () => [failOnce(key)]), [3]);
});

test('a stage that still adds one by hand cannot raise the count twice in a run', () => {
  const key = 'hand-counted';
  const byHand = () => {
    const attempts = (getWorkItem(JOB, key)?.attempts ?? 0) + 1;
    markWorkItem(JOB, key, 'failed', { attempts, detail: { name: key } });
  };
  inRun('run-by-hand-1', null, () => { byHand(); byHand(); byHand(); });
  assert.equal(getWorkItem(JOB, key)!.attempts, 1);
  inRun('run-by-hand-2', null, () => { byHand(); byHand(); });
  assert.equal(getWorkItem(JOB, key)!.attempts, 2);
});

test('outside a workflow run every try counts, as before', () => {
  const key = 'no-run';
  const saved = process.env.LOCALJOBS_WORKFLOW_RUN_ID;
  delete process.env.LOCALJOBS_WORKFLOW_RUN_ID;
  try {
    assert.deepEqual([failOnce(key), failOnce(key), failOnce(key)], [1, 2, 3]);
  } finally {
    if (saved !== undefined) process.env.LOCALJOBS_WORKFLOW_RUN_ID = saved;
  }
});

test('a soft stop between two runs does not disturb the count', () => {
  const key = 'soft-stopped';
  inRun('run-soft-1', null, () => failOnce(key));
  // The next run stops at a quota before trying it: recorded skipped with the count it had.
  inRun('run-soft-2', null, () => markWorkItem(JOB, key, 'skipped', { attempts: nextItemAttempt(JOB, key) - 1, detail: { name: key } }));
  assert.equal(getWorkItem(JOB, key)!.attempts, 1);
  assert.deepEqual(inRun('run-soft-3', null, () => [failOnce(key)]), [2]);
});
