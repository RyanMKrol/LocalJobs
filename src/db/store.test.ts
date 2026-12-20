// Store tests for the workflow + service helpers. Runs against the scratch DB set
// by `npm test` (LOCALJOBS_DB). Self-asserting: throws on failure.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import {
  addWorkflowLog, backfillServiceUsage, createWorkflowRun, createRun, finishWorkflowRun, finishRun,
  getWorkflow, getWorkflowJobs, getWorkflowLogs, getWorkflowRun, getWorkflowRunRoots, getServiceRow, getWorkItem, hasActiveWorkflowRun,
  hasJobAdvancedAnyItem, workflowRunAdvancedAnyItem, setRunNoop, jobSoftStoppedThisRun, workflowRunItemTally, workflowStuckCount, stalledJobsInRun,
  ignoreWorkItem, ignoredItems, ignoredItemKeys, ignoredWorkItemDetails, ignoreSurfacedItem, ignoreSurfacedItems, unignoreSurfacedItem, unignoreSurfacedItems, isWorkItemDone,
  listRunsForWorkflowRun, listServices, listWorkflows, markWorkItem, noForwardProgress, orphanedWorkItems, selectPendingRoots, workflowProgressSignature, workflowRetryableCount, stageIoLists, workItemMarkdownPath, workflowHasRunLinkage,
  pruneOrphanedWorkItems, reapOrphanWorkflowRuns, recordServiceCall, recordSkippedRun, recordUsage, rollUpWorkflowProgress, setProgress,
  serviceCallsThisMonth, serviceCallsToday, stuckCount, stuckItems, syncJob, syncWorkflow, syncService,
  tryReserveMinInterval, tryReserveServiceSlot, unstickWorkItem, updateServiceLimits, updateWorkflowSchedule, updateWorkflowConcurrency, updateWorkflowNotifyEnabled, setWorkflowCertified, updateJobTimeout, getJob, usageThisMonth,
  bulkUnstickItems, bulkIgnoreItems,
  deleteWorkflowCompletely, deleteJobCompletely, deleteServiceCompletely,
  recordServiceConsumer, listServiceConsumers,
  deleteNullDetailSuccessItems,
  listStaleOverrides,
  serviceCacheCounts, clearServiceCache, setCachedServiceResponse, listServiceCacheRows,
} from './store.js';
import { callService, QuotaExceededError, registerService } from '../core/services.js';
import { db } from './index.js';

// member jobs must exist (runs.job_name FK → jobs.name)
for (const n of ['t-a', 't-b', 't-c']) syncJob({ name: n, run: async () => {} });

// workflow sync + edges
syncWorkflow({ name: 't-pipe', description: 'd', schedule: '0 2 * * *', jobs: [{ job: 't-a' }, { job: 't-b', dependsOn: ['t-a'] }] });
assert.equal(getWorkflow('t-pipe')?.schedule, '0 2 * * *');
assert.deepEqual(getWorkflowJobs('t-pipe'), [{ job_name: 't-a', depends_on: [] }, { job_name: 't-b', depends_on: ['t-a'] }]);

// re-sync replaces membership/edges
syncWorkflow({ name: 't-pipe', jobs: [{ job: 't-a' }, { job: 't-b' }, { job: 't-c', dependsOn: ['t-a'] }] });
assert.equal(getWorkflowJobs('t-pipe').length, 3);

// getWorkflowJobs (T353): DAG (topological) order, not the PK-index's alphabetical
// row order — job names are chosen so alphabetical order would scramble the chain.
for (const n of ['z-first', 'a-second', 'm-third']) syncJob({ name: n, run: async () => {} });
syncWorkflow({
  name: 't-dag-order',
  jobs: [
    { job: 'z-first' },
    { job: 'a-second', dependsOn: ['z-first'] },
    { job: 'm-third', dependsOn: ['a-second'] },
  ],
});
assert.deepEqual(
  getWorkflowJobs('t-dag-order').map((m) => m.job_name),
  ['z-first', 'a-second', 'm-third'],
);

// fan-in shape: two independent branches feeding one join stage — only require
// that the join comes after both its dependencies; order between the two
// independent branches is unconstrained.
for (const n of ['fi-a', 'fi-b', 'fi-join']) syncJob({ name: n, run: async () => {} });
syncWorkflow({
  name: 't-dag-fanin',
  jobs: [
    { job: 'fi-a' },
    { job: 'fi-b' },
    { job: 'fi-join', dependsOn: ['fi-a', 'fi-b'] },
  ],
});
{
  const order = getWorkflowJobs('t-dag-fanin').map((m) => m.job_name);
  const joinIdx = order.indexOf('fi-join');
  assert.ok(joinIdx > order.indexOf('fi-a'));
  assert.ok(joinIdx > order.indexOf('fi-b'));
}

// ── editable schedule (T135): user-owned override reconciled across code-sync ──
{
  syncWorkflow({ name: 't-sched', schedule: '0 2 * * *', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-sched')?.schedule, '0 2 * * *', 'code schedule seeded');
  assert.equal(getWorkflow('t-sched')?.schedule_overridden, 0, 'not overridden initially');

  // user edits the schedule → flips schedule_overridden
  const updated = updateWorkflowSchedule('t-sched', '30 4 * * *');
  assert.equal(updated?.schedule, '30 4 * * *', 'updateWorkflowSchedule sets the value');
  assert.equal(updated?.schedule_overridden, 1, 'updateWorkflowSchedule flips schedule_overridden');

  // a CODE-sync now PRESERVES the user's schedule (the reconcile, like enabled)
  syncWorkflow({ name: 't-sched', schedule: '0 2 * * *', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-sched')?.schedule, '30 4 * * *', 'overridden schedule survives re-sync');
  assert.equal(getWorkflow('t-sched')?.schedule_overridden, 1, 'override flag survives re-sync');

  // an empty/blank value clears to NULL = manual-only (still overridden)
  const cleared = updateWorkflowSchedule('t-sched', '   ');
  assert.equal(cleared?.schedule, null, 'blank input clears schedule to manual-only');
  assert.equal(cleared?.schedule_overridden, 1, 'still overridden after clear');
  syncWorkflow({ name: 't-sched', schedule: '0 2 * * *', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-sched')?.schedule, null, 'cleared-to-null override survives re-sync');

  // unknown workflow → undefined (no row touched)
  assert.equal(updateWorkflowSchedule('t-no-such-wf', '0 1 * * *'), undefined, 'unknown workflow → undefined');
}
console.log('  ✓ updateWorkflowSchedule: set/clear + schedule_overridden reconcile across sync (T135)');

// ── editable job timeoutMs (T297): user-owned override reconciled across code-sync ──
{
  syncJob({ name: 't-timeout', timeoutMs: 60_000, run: async () => {} });
  assert.equal(getJob('t-timeout')?.timeout_ms, 60_000, 'code timeoutMs seeded');
  assert.equal(getJob('t-timeout')?.timeout_ms_overridden, 0, 'not overridden initially');

  // user edits the timeout → flips timeout_ms_overridden
  const updated = updateJobTimeout('t-timeout', 120_000);
  assert.equal(updated?.timeout_ms, 120_000, 'updateJobTimeout sets the value');
  assert.equal(updated?.timeout_ms_overridden, 1, 'updateJobTimeout flips timeout_ms_overridden');

  // a CODE-sync with the SAME original manifest timeoutMs now PRESERVES the user's
  // override (the reconcile, mirroring schedule/maxConcurrency)
  syncJob({ name: 't-timeout', timeoutMs: 60_000, run: async () => {} });
  assert.equal(getJob('t-timeout')?.timeout_ms, 120_000, 'overridden timeout survives re-sync');
  assert.equal(getJob('t-timeout')?.timeout_ms_overridden, 1, 'override flag survives re-sync');

  // unknown job → undefined (no row touched)
  assert.equal(updateJobTimeout('t-no-such-job', 1000), undefined, 'unknown job → undefined');
}
console.log('  ✓ updateJobTimeout: set + timeout_ms_overridden reconcile across sync (T297)');

// ── editable maxConcurrency (T169): user-owned override reconciled across code-sync ──
{
  syncWorkflow({ name: 't-conc', maxConcurrency: 4, jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-conc')?.max_concurrency, 4, 'manifest maxConcurrency seeded');
  assert.equal(getWorkflow('t-conc')?.max_concurrency_overridden, 0, 'not overridden initially');

  // a non-overridden value is refreshed by a code-sync (manifest changes to 8)
  syncWorkflow({ name: 't-conc', maxConcurrency: 8, jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-conc')?.max_concurrency, 8, 'non-overridden value refreshes from manifest');

  // user edits → flips max_concurrency_overridden
  const updated = updateWorkflowConcurrency('t-conc', 2);
  assert.equal(updated?.max_concurrency, 2, 'updateWorkflowConcurrency sets the value');
  assert.equal(updated?.max_concurrency_overridden, 1, 'updateWorkflowConcurrency flips the override flag');

  // a CODE-sync now PRESERVES the user's value (the reconcile, like schedule/enabled)
  syncWorkflow({ name: 't-conc', maxConcurrency: 8, jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-conc')?.max_concurrency, 2, 'overridden value survives re-sync');
  assert.equal(getWorkflow('t-conc')?.max_concurrency_overridden, 1, 'override flag survives re-sync');

  // invalid values are rejected (must be ≥ 1 OR exactly 0 = unlimited sentinel, T201)
  assert.throws(() => updateWorkflowConcurrency('t-conc', -1), /unlimited/, 'rejects negative');
  assert.throws(() => updateWorkflowConcurrency('t-conc', 1.5), /positive integer/, 'rejects non-integer');

  // unknown workflow → undefined (no row touched)
  assert.equal(updateWorkflowConcurrency('t-no-such-wf', 3), undefined, 'unknown workflow → undefined');
}
console.log('  ✓ updateWorkflowConcurrency: set + max_concurrency_overridden reconcile across sync (T169)');

// ── editable notifyEnabled (T285): user-owned override reconciled across code-sync ──
{
  syncWorkflow({ name: 't-notify', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-notify')?.notify_enabled, 1, 'default notifyEnabled ON when manifest omits it');
  assert.equal(getWorkflow('t-notify')?.notify_enabled_overridden, 0, 'not overridden initially');

  // manifest explicitly false is seeded (non-overridden)
  syncWorkflow({ name: 't-notify', notifyEnabled: false, jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-notify')?.notify_enabled, 0, 'non-overridden value refreshes from manifest');

  // user edits → flips notify_enabled_overridden
  const updated = updateWorkflowNotifyEnabled('t-notify', true);
  assert.equal(updated?.notify_enabled, 1, 'updateWorkflowNotifyEnabled sets the value');
  assert.equal(updated?.notify_enabled_overridden, 1, 'updateWorkflowNotifyEnabled flips the override flag');

  // a CODE-sync now PRESERVES the user's value (the reconcile, like schedule/concurrency)
  syncWorkflow({ name: 't-notify', notifyEnabled: false, jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-notify')?.notify_enabled, 1, 'overridden value survives re-sync');
  assert.equal(getWorkflow('t-notify')?.notify_enabled_overridden, 1, 'override flag survives re-sync');

  // unknown workflow → undefined (no row touched)
  assert.equal(updateWorkflowNotifyEnabled('t-no-such-wf', false), undefined, 'unknown workflow → undefined');
}
console.log('  ✓ updateWorkflowNotifyEnabled: set + notify_enabled_overridden reconcile across sync (T285)');

// ── plain user-set certified flag (T497): toggle-only, no code-sync reconcile ──
{
  syncWorkflow({ name: 't-certified', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-certified')?.certified, 0, 'default certified 0 (not certified)');

  const on = setWorkflowCertified('t-certified', true);
  assert.equal(on?.certified, 1, 'setWorkflowCertified(true) sets certified = 1');

  const off = setWorkflowCertified('t-certified', false);
  assert.equal(off?.certified, 0, 'setWorkflowCertified(false) sets certified = 0');

  // a re-sync must NOT touch/reset certified either way
  setWorkflowCertified('t-certified', true);
  syncWorkflow({ name: 't-certified', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-certified')?.certified, 1, 'certified survives an unrelated re-sync');

  // unknown workflow → undefined (no row touched)
  assert.equal(setWorkflowCertified('t-no-such-wf', true), undefined, 'unknown workflow → undefined');
}
console.log('  ✓ setWorkflowCertified: toggle + survives code-sync untouched (T497)');

// ── manifest-owned category (T292): always tracks the manifest, no override ──
{
  syncWorkflow({ name: 't-cat-a', category: 'second-brain', jobs: [{ job: 't-a' }] });
  syncWorkflow({ name: 't-cat-b', jobs: [{ job: 't-a' }] });

  assert.equal(getWorkflow('t-cat-a')?.category, 'second-brain', 'category matches manifest value');
  assert.equal(getWorkflow('t-cat-b')?.category, 'uncategorized', 'omitted category defaults to uncategorized');

  const rows = listWorkflows();
  assert.equal(rows.find((r) => r.name === 't-cat-a')?.category, 'second-brain', 'listWorkflows surfaces category');

  // re-sync with a DIFFERENT category value updates the stored value (no preservation/override)
  syncWorkflow({ name: 't-cat-a', category: 'recommendations', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t-cat-a')?.category, 'recommendations', 'category always tracks the manifest across re-sync');
}
console.log('  ✓ category: manifest-owned, always refreshed from code, defaults to uncategorized (T292)');

// ── manifest-owned idempotencyNote (T613): always tracks the manifest, no override ──
{
  syncWorkflow({ name: 't-idem-a', idempotencyNote: 'Tracks per-item completion via work_items.', jobs: [{ job: 't-a' }] });
  syncWorkflow({ name: 't-idem-b', jobs: [{ job: 't-a' }] });

  assert.equal(
    getWorkflow('t-idem-a')?.idempotency_note,
    'Tracks per-item completion via work_items.',
    'idempotency_note matches manifest value',
  );
  assert.equal(getWorkflow('t-idem-b')?.idempotency_note, '', 'omitted idempotencyNote defaults to empty string');

  const rows = listWorkflows();
  assert.equal(
    rows.find((r) => r.name === 't-idem-a')?.idempotency_note,
    'Tracks per-item completion via work_items.',
    'listWorkflows surfaces idempotency_note',
  );

  // re-sync with a DIFFERENT note updates the stored value (no preservation/override)
  syncWorkflow({ name: 't-idem-a', idempotencyNote: 'Re-scans fully every run; notify-log dedup only.', jobs: [{ job: 't-a' }] });
  assert.equal(
    getWorkflow('t-idem-a')?.idempotency_note,
    'Re-scans fully every run; notify-log dedup only.',
    'idempotency_note always tracks the manifest across re-sync',
  );
}
console.log('  ✓ idempotencyNote: manifest-owned, always refreshed from code, defaults to empty string (T613)');

// workflow run + linked member runs + skip + logs
const pr = createWorkflowRun('t-pipe', 'manual');
assert.ok(hasActiveWorkflowRun('t-pipe'));
const r1 = createRun('t-a', 'workflow', 1, pr);
finishRun(r1, 'success', { exitCode: 0 });
recordSkippedRun('t-c', pr, 'skipped: upstream t-a did not succeed');
const members = listRunsForWorkflowRun(pr);
assert.equal(members.length, 2);
assert.ok(members.some((m) => m.status === 'skipped'));
assert.equal(members.find((m) => m.status === 'success')?.workflow_run_id, pr);
addWorkflowLog(pr, 'stage t-a finished');
assert.equal(getWorkflowLogs(pr).length, 1);
finishWorkflowRun(pr, 'partial');
assert.equal(getWorkflowRun(pr)?.status, 'partial');
assert.ok(!hasActiveWorkflowRun('t-pipe'));

// orphan reaping
const pr2 = createWorkflowRun('t-pipe', 'manual');
assert.ok(reapOrphanWorkflowRuns() >= 1);
assert.equal(getWorkflowRun(pr2)?.status, 'cancelled');
assert.equal(workflowRetryableCount(['t-a', 't-b', 't-c'], 4), 0);

// services: sync + quota count + atomic rate reservation
syncService({ name: 't-svc', ratePerMinute: 2, dailyCap: 5, monthlyCap: 50, paid: true });
assert.ok(listServices().some((s) => s.name === 't-svc'));
recordServiceCall('t-svc');
assert.equal(serviceCallsToday('t-svc'), 1);
assert.equal(tryReserveServiceSlot('t-rate', 2), true);
assert.equal(tryReserveServiceSlot('t-rate', 2), true);
assert.equal(tryReserveServiceSlot('t-rate', 2), false); // rate of 2/min exhausted

// min-interval (fixed spacing) reservation
assert.equal(tryReserveMinInterval('t-mi', 10_000), true); // no prior call
assert.equal(tryReserveMinInterval('t-mi', 10_000), false); // <10s since last call

console.log('  ✓ store workflow + service helpers');

// ── rollUpWorkflowProgress: completed-stage stepping, no in-flight partial credit (T081) ──
// Four-stage workflow → denominator 4. Progress counts ONLY terminal members:
// the bar stays at 0% until the first stage finishes, then steps in 100/4 = 25.
syncWorkflow({ name: 't-rollup', jobs: [{ job: 't-a' }, { job: 't-b' }, { job: 't-c' }, { job: 't-d' }] });
syncJob({ name: 't-d', run: async () => {} });
const rp = createWorkflowRun('t-rollup', 'manual');
assert.equal(rollUpWorkflowProgress(rp), 0, 'no member runs yet → 0%');

const ra = createRun('t-a', 'workflow', 1, rp);
finishRun(ra, 'success', { exitCode: 0 });
assert.equal(rollUpWorkflowProgress(rp), 25, 'one completed stage → 25%');

// An in-flight member at 50% earns NO partial credit — the bar stays at 25%.
const rb = createRun('t-b', 'workflow', 1, rp);
createRun('t-c', 'workflow', 1, rp); // running at 0% contributes nothing
setProgress(rb, 50, 'halfway');
assert.equal(getWorkflowRun(rp)?.progress, 25, 'in-flight member does not move the bar');

// t-b reaching a terminal state steps the bar a whole stage → 2/4 = 50%.
finishRun(rb, 'success', { exitCode: 0 });
assert.equal(rollUpWorkflowProgress(rp), 50, 'second completed stage → 50%');

// A failed member is also terminal → still counts as a completed stage (3/4 = 75%).
const rc = createRun('t-c', 'workflow', 2, rp);
finishRun(rc, 'failed', { exitCode: 1 });
assert.equal(rollUpWorkflowProgress(rp), 75, 'failed member is terminal → counts toward stepping');
console.log('  ✓ rollUpWorkflowProgress: completed-stage stepping, no in-flight partial credit');

// ── backfillServiceUsage: idempotent top-up from job_usage → service_usage (T013) ──
// Simulate the pre-migration state: a job that metered onto job_usage but whose
// shared service_usage under-counts. The backfill reconciles the gap once.
for (let i = 0; i < 5; i++) recordUsage('t-bf-job'); // legacy per-job meter = 5
recordServiceCall('t-bf-svc'); // shared meter already has 1 (a post-migration call)
{
  const jobMonth = usageThisMonth('t-bf-job');
  const svcBefore = serviceCallsThisMonth('t-bf-svc');
  assert.equal(jobMonth, 5);
  assert.equal(svcBefore, 1);
  const topup = Math.max(0, jobMonth - svcBefore); // 4
  backfillServiceUsage('t-bf-svc', topup);
  assert.equal(serviceCallsThisMonth('t-bf-svc'), 5, 'service_usage reconciled to job_usage');
  // Idempotent: re-running with the recomputed diff (now 0) is a no-op.
  const topup2 = Math.max(0, usageThisMonth('t-bf-job') - serviceCallsThisMonth('t-bf-svc'));
  assert.equal(topup2, 0);
  backfillServiceUsage('t-bf-svc', topup2);
  assert.equal(serviceCallsThisMonth('t-bf-svc'), 5, 'no double-count on second run');
  // A non-positive count is a guarded no-op.
  backfillServiceUsage('t-bf-svc', -3);
  assert.equal(serviceCallsThisMonth('t-bf-svc'), 5);
}
console.log('  ✓ backfillServiceUsage idempotent top-up (no double-count)');

// ── QuotaExceededError soft-fail: the path the jobs now rely on as SOLE governor ──
// With per-job caps removed, an exhausted service quota is what stops the loop.
// Model the job's per-item loop: callService throws QuotaExceededError → break,
// leaving the unprocessed item un-done (resumes next run).
{
  registerService({ name: 't-quota', monthlyCap: 2, paid: true });
  syncService({ name: 't-quota', monthlyCap: 2, paid: true });
  const items = ['a', 'b', 'c', 'd'];
  const processed: string[] = [];
  let stopped = false;
  for (const item of items) {
    try {
      await callService('t-quota', async () => { processed.push(item); });
    } catch (e) {
      assert.ok(e instanceof QuotaExceededError && e.retryable === true && e.window === 'monthly');
      stopped = true;
      break; // graceful stop — remaining items left un-done for the next run
    }
  }
  assert.ok(stopped, 'loop stopped on QuotaExceededError once the quota was hit');
  assert.deepEqual(processed, ['a', 'b'], 'only the in-quota items ran; the rest are deferred');
  assert.equal(serviceCallsThisMonth('t-quota'), 2, 'no usage recorded past the cap');
}
console.log('  ✓ QuotaExceededError soft-fail stops the loop (service quota is sole governor)');

// ── pruneOrphanedWorkItems: manual prune of orphaned ledger rows (T014) ──
// The case that orphaned the old-id perfume rows: ledger keys that are no
// longer in the job's current input must be removable manually, while keys
// still in the input are kept.
{
  syncJob({ name: 't-prune', run: async () => {} });
  markWorkItem('t-prune', 'keep-1', 'success');
  markWorkItem('t-prune', 'keep-2', 'failed', { attempts: 4 });
  markWorkItem('t-prune', 'orphan-1', 'success');
  markWorkItem('t-prune', 'orphan-2', 'failed', { attempts: 2 });
  const current = ['keep-1', 'keep-2'];

  // preview surfaces only the orphans and modifies nothing
  const preview = orphanedWorkItems('t-prune', current);
  assert.deepEqual(preview.map((r) => r.item_key), ['orphan-1', 'orphan-2']);
  assert.ok(getWorkItem('t-prune', 'orphan-1'), 'preview did not delete');

  // prune removes the orphans, returns exactly what it removed, keeps current
  const removed = pruneOrphanedWorkItems('t-prune', current);
  assert.deepEqual(removed.map((r) => r.item_key), ['orphan-1', 'orphan-2']);
  assert.equal(getWorkItem('t-prune', 'orphan-1'), undefined, 'orphan removed');
  assert.equal(getWorkItem('t-prune', 'orphan-2'), undefined, 'orphan removed');
  assert.ok(getWorkItem('t-prune', 'keep-1'), 'current item kept');
  assert.ok(getWorkItem('t-prune', 'keep-2'), 'current item kept');

  // idempotent: a second prune with the same current set is a no-op
  assert.deepEqual(pruneOrphanedWorkItems('t-prune', current), []);

  // a Set works as the current-input set, and a key not in the ledger is harmless
  assert.deepEqual(orphanedWorkItems('t-prune', new Set(['keep-1', 'keep-2', 'never-existed'])), []);

  // an empty current set orphans everything (the API guards this; the store obeys)
  const wiped = pruneOrphanedWorkItems('t-prune', []);
  assert.deepEqual(wiped.map((r) => r.item_key), ['keep-1', 'keep-2']);
  assert.equal(getWorkItem('t-prune', 'keep-1'), undefined, 'empty set pruned all');
}
console.log('  ✓ pruneOrphanedWorkItems removes orphaned keys, keeps current (manual prune)');

// ── ignoreWorkItem: manually park a stuck item permanently (T017/T033) ──
// There is ONE manual-park concept ("ignored"): genuinely-bad-data items that
// will never process must be removable from the stuck list by hand — never
// automatically — distinct from unstick/retry, and surfaced ONLY on the
// overview's Ignored tile (never counted as stuck).
{
  syncJob({ name: 't-ignore', run: async () => {} });
  markWorkItem('t-ignore', 'bad-1', 'failed', { attempts: 4 }); // stuck
  markWorkItem('t-ignore', 'bad-2', 'failed', { attempts: 4 }); // stuck
  markWorkItem('t-ignore', 'ok-1', 'success');

  const stuckBefore = stuckItems().filter((i) => i.job_name === 't-ignore');
  assert.deepEqual(stuckBefore.map((i) => i.item_key).sort(), ['bad-1', 'bad-2']);
  assert.equal(stuckCount('t-ignore'), 2);

  // ignore bad-1 → row updated, parked as 'ignored'
  assert.equal(ignoreWorkItem('t-ignore', 'bad-1'), 1);
  assert.equal(getWorkItem('t-ignore', 'bad-1')?.status, 'ignored');

  // ignored item is gone from the stuck list and the count (NEVER counted stuck)
  const stuckAfter = stuckItems().filter((i) => i.job_name === 't-ignore');
  assert.deepEqual(stuckAfter.map((i) => i.item_key), ['bad-2'], 'ignored item left the stuck list');
  assert.equal(stuckCount('t-ignore'), 1);

  // ignoredItems() surfaces it (the overview-only Ignored tile) — and ONLY it
  const ignoredList = ignoredItems().filter((i) => i.job_name === 't-ignore');
  assert.deepEqual(ignoredList.map((i) => i.item_key), ['bad-1'], 'ignored item shows on the Ignored list');

  // an ignored item counts as done — never reprocessed/resurrected on a re-run
  assert.equal(isWorkItemDone('t-ignore', 'bad-1', 4), true, 'ignored = done, never reprocessed');

  // ignore persists across re-runs: even re-running the same key, an ignored
  // item stays ignored (the job skips it via isWorkItemDone, so the row is not
  // touched) — and it is still NOT stuck.
  assert.equal(getWorkItem('t-ignore', 'bad-1')?.status, 'ignored', 'still ignored after a re-run cycle');
  assert.equal(stuckCount('t-ignore'), 1, 'ignored item never resurfaces as stuck');

  // ignore only acts on a failed row: a no-op on success, and idempotent on
  // an already-ignored row (it's no longer 'failed')
  assert.equal(ignoreWorkItem('t-ignore', 'ok-1'), 0, 'cannot ignore a success');
  assert.equal(getWorkItem('t-ignore', 'ok-1')?.status, 'success');
  assert.equal(ignoreWorkItem('t-ignore', 'bad-1'), 0, 'already ignored → no-op');
  assert.equal(ignoreWorkItem('t-ignore', 'never-existed'), 0, 'unknown key → no-op');

  // distinct from unstick: unstick DELETES (to retry), ignore PARKS (kept, done).
  // unstick won't touch an ignored row; the still-stuck bad-2 can be unstuck.
  assert.equal(unstickWorkItem('t-ignore', 'bad-1'), 0, 'unstick does not delete an ignored row');
  assert.ok(getWorkItem('t-ignore', 'bad-1'), 'ignored row still present after unstick attempt');
  assert.equal(unstickWorkItem('t-ignore', 'bad-2'), 1, 'a still-stuck item can be unstuck');
  assert.equal(getWorkItem('t-ignore', 'bad-2'), undefined, 'unstick removed the stuck row');
}
console.log('  ✓ ignoreWorkItem parks a stuck item (manual, persists, off stuck list, on Ignored list)');

// ── skipped outcome: soft-stop for quota exhaustion (T225) ──
// `skipped` means "quota hit — retry on the next run when quota resets".
// It must NOT be treated as done, NOT appear in the stuck list, and NOT be
// confused with success (no real output was produced).
{
  syncJob({ name: 't-skipped', run: async () => {} });
  markWorkItem('t-skipped', 'quota-hit', 'skipped', { attempts: 0, detail: { name: 'Quota Place' } });
  markWorkItem('t-skipped', 'already-ok', 'success');
  markWorkItem('t-skipped', 'real-fail', 'failed', { attempts: 4 });

  // skipped is NOT done — item will be retried when quota resets
  assert.equal(isWorkItemDone('t-skipped', 'quota-hit', 4), false, 'skipped item is not done');
  assert.equal(isWorkItemDone('t-skipped', 'already-ok', 4), true, 'success item is done');

  // skipped is NOT stuck — stuck list only contains failed-exhausted rows
  const stuck = stuckItems().filter((i) => i.job_name === 't-skipped');
  assert.deepEqual(stuck.map((i) => i.item_key), ['real-fail'], 'skipped item absent from stuck list');
  assert.equal(stuckCount('t-skipped'), 1, 'skipped does not inflate stuck count');

  // skipped status is stored and readable
  const row = getWorkItem('t-skipped', 'quota-hit');
  assert.equal(row?.status, 'skipped');
  assert.equal(row?.attempts, 0, 'soft-stop records prior attempt count, not incremented');

  // re-marking the same item as skipped is idempotent (upsert updates updated_at)
  markWorkItem('t-skipped', 'quota-hit', 'skipped', { attempts: 0, detail: { name: 'Quota Place' } });
  assert.equal(getWorkItem('t-skipped', 'quota-hit')?.status, 'skipped');

  // clean up the failed row so it doesn't bleed into the bulk-unstick 'all' count below
  unstickWorkItem('t-skipped', 'real-fail');
}
console.log('  ✓ skipped outcome: not done, not stuck, retried on next run');

// ── bulkUnstickItems / bulkIgnoreItems: scope + only-failed guard (T118) ──
// Bulk operations act ONLY on currently-'failed' rows; success/ignored rows are
// untouched. Scopes: 'all' (no filter), 'job' (one job), 'workflow' (member jobs).
{
  syncJob({ name: 'bk-j1', run: async () => {} });
  syncJob({ name: 'bk-j2', run: async () => {} });
  syncWorkflow({ name: 'bk-wf', description: 'd', schedule: null, jobs: [{ job: 'bk-j1' }, { job: 'bk-j2' }] });

  function seedBulk() {
    markWorkItem('bk-j1', 'bk-f1', 'failed', { attempts: 4 });
    markWorkItem('bk-j1', 'bk-f2', 'failed', { attempts: 4 });
    markWorkItem('bk-j1', 'bk-ok', 'success');
    markWorkItem('bk-j2', 'bk-f3', 'failed', { attempts: 4 });
    markWorkItem('bk-j2', 'bk-ig', 'ignored');
  }

  // -- bulk-unstick: job scope removes only that job's failed rows --
  seedBulk();
  assert.equal(bulkUnstickItems({ type: 'job', jobName: 'bk-j1' }), 2, 'job scope removes 2 failed rows');
  assert.equal(getWorkItem('bk-j1', 'bk-f1'), undefined, 'bk-f1 deleted');
  assert.equal(getWorkItem('bk-j1', 'bk-f2'), undefined, 'bk-f2 deleted');
  assert.equal(getWorkItem('bk-j1', 'bk-ok')?.status, 'success', 'success row untouched');
  assert.ok(getWorkItem('bk-j2', 'bk-f3'), 'bk-j2 rows untouched by job scope');

  // -- bulk-ignore: workflow scope acts only on member jobs --
  seedBulk(); // re-seed (bk-j1 rows were deleted)
  const wfJobNames = getWorkflowJobs('bk-wf').map((m) => m.job_name);
  assert.equal(bulkIgnoreItems({ type: 'workflow', jobNames: wfJobNames }), 3, 'workflow scope ignores 3 failed rows (2 bk-j1 + 1 bk-j2)');
  assert.equal(getWorkItem('bk-j1', 'bk-f1')?.status, 'ignored', 'bk-f1 ignored');
  assert.equal(getWorkItem('bk-j1', 'bk-f2')?.status, 'ignored', 'bk-f2 ignored');
  assert.equal(getWorkItem('bk-j2', 'bk-f3')?.status, 'ignored', 'bk-f3 ignored');
  assert.equal(getWorkItem('bk-j2', 'bk-ig')?.status, 'ignored', 'already-ignored row untouched (still ignored, 0 updates)');
  assert.equal(getWorkItem('bk-j1', 'bk-ok')?.status, 'success', 'success row untouched by bulk-ignore');

  // -- bulk-unstick: 'all' scope across all jobs --
  // Reset: re-seed bk-j1 with fresh failed rows; bk-j2 rows are now ignored → not touched
  markWorkItem('bk-j1', 'bk-f1', 'failed', { attempts: 4 });
  markWorkItem('bk-j1', 'bk-f2', 'failed', { attempts: 4 });
  markWorkItem('bk-j2', 'bk-f4', 'failed', { attempts: 4 });
  assert.equal(bulkUnstickItems({ type: 'all' }), 3, 'all scope removes all failed rows across all jobs');
  assert.equal(getWorkItem('bk-j1', 'bk-f1'), undefined, 'bk-f1 gone');
  assert.equal(getWorkItem('bk-j2', 'bk-f4'), undefined, 'bk-f4 gone');
  assert.equal(getWorkItem('bk-j2', 'bk-f3')?.status, 'ignored', 'ignored row untouched by all-scope unstick');

  // -- empty jobNames: workflow scope with no members is a no-op --
  assert.equal(bulkUnstickItems({ type: 'workflow', jobNames: [] }), 0, 'empty jobNames → 0 changes');
  assert.equal(bulkIgnoreItems({ type: 'workflow', jobNames: [] }), 0, 'empty jobNames → 0 changes');
}
console.log('  ✓ bulkUnstickItems/bulkIgnoreItems: scope (all/job/workflow), only-failed guard');

// ── input lineage + run-limit root selection (T094) ──
// The framework tracks each work item's originating-input root_key so a manual
// run-limit can bound N roots and run ALL their fan-out. Covers the resolution
// rule (explicit / inherit-from-parent / default-to-key), selectPendingRoots
// (fresh → first N, resumed → skips done, N > pending → all), the run row's
// run_limit/selected_roots, and a fan-out fixture (1 root → many descendants).
{
  syncJob({ name: 'lin-root', run: async () => {} });
  syncJob({ name: 'lin-child', run: async () => {} });

  // rule 3: no lineage opts → item is its own root
  markWorkItem('lin-root', 'r1', 'success');
  assert.equal(getWorkItem('lin-root', 'r1')?.root_key, 'r1', 'default root = item_key');
  assert.equal(getWorkItem('lin-root', 'r1')?.parent_key, null, 'a root has no parent');

  // rule 1: explicit rootKey wins, and parent_key is recorded
  markWorkItem('lin-child', 'placeA', 'success', { rootKey: 'r1', parentKey: 'r1', parentJob: 'lin-root' });
  assert.equal(getWorkItem('lin-child', 'placeA')?.root_key, 'r1', 'explicit rootKey used');
  assert.equal(getWorkItem('lin-child', 'placeA')?.parent_key, 'r1', 'parent_key recorded');

  // rule 2: inherit the parent row's root_key when only parentKey is given
  markWorkItem('lin-child', 'grandB', 'success', { parentKey: 'placeA', parentJob: 'lin-child' });
  assert.equal(getWorkItem('lin-child', 'grandB')?.root_key, 'r1', 'root inherited from parent row');

  // rule 2 fallback: a missing parent row → parentKey itself becomes the root
  markWorkItem('lin-child', 'orphanC', 'success', { parentKey: 'no-such-parent', parentJob: 'lin-child' });
  assert.equal(getWorkItem('lin-child', 'orphanC')?.root_key, 'no-such-parent', 'fallback to parentKey when parent absent');
}
console.log('  ✓ markWorkItem lineage resolution (explicit / inherit / default-to-key)');

// workItemMarkdownPath: returns the recorded detail.markdown, else null (T110)
{
  syncJob({ name: 'md-job', run: async () => {} });
  markWorkItem('md-job', 'with-md', 'success', { detail: { name: 'X', markdown: '/some/where/data/out/markdown/x.md' } });
  markWorkItem('md-job', 'no-md', 'success', { detail: { name: 'Y' } });
  markWorkItem('md-job', 'no-detail', 'success');
  assert.equal(workItemMarkdownPath('md-job', 'with-md'), '/some/where/data/out/markdown/x.md', 'returns recorded markdown path');
  assert.equal(workItemMarkdownPath('md-job', 'no-md'), null, 'no markdown key → null');
  assert.equal(workItemMarkdownPath('md-job', 'no-detail'), null, 'no detail → null');
  assert.equal(workItemMarkdownPath('md-job', 'missing'), null, 'missing item → null');
}
console.log('  ✓ workItemMarkdownPath (recorded path / null)');

// markWorkItem normalizes detail.markdown/detail.path to workflows-root-relative
// paths (T447) — an absolute path under the workflows root is stored relative;
// a path outside the root is left untouched.
{
  const underRoot = fileURLToPath(new URL('../workflows/plex-space-saver/data/out/size-breakdown.json', import.meta.url));
  syncJob({ name: 'path-norm-job', run: async () => {} });
  markWorkItem('path-norm-job', 'under-root', 'success', { detail: { name: 'A', markdown: underRoot } });
  markWorkItem('path-norm-job', 'outside-root', 'success', { detail: { name: 'B', path: '/tmp/definitely-outside/x.json' } });
  assert.equal(
    workItemMarkdownPath('path-norm-job', 'under-root'),
    'plex-space-saver/data/out/size-breakdown.json',
    'absolute path under WORKFLOWS_ROOT stored relative',
  );
  const outsideRow = getWorkItem('path-norm-job', 'outside-root');
  const outsideDetail = JSON.parse(outsideRow?.detail ?? '{}') as { path?: string };
  assert.equal(outsideDetail.path, '/tmp/definitely-outside/x.json', 'path outside the workflows root left unchanged');
}
console.log('  ✓ markWorkItem normalizes detail.markdown/detail.path to workflows-root-relative paths');

{
  // selectPendingRoots: fresh DB → first N candidates in input order.
  // Pipeline: sel-a (entry) → sel-b (terminal). terminalJobs = ['sel-b'].
  syncJob({ name: 'sel-a', run: async () => {} });
  syncJob({ name: 'sel-b', run: async () => {} });
  const members = ['sel-a', 'sel-b'];
  const terminal = ['sel-b'];
  const candidates = ['c1', 'c2', 'c3', 'c4', 'c5'];
  assert.deepEqual(selectPendingRoots(members, terminal, candidates, 2, 4), ['c1', 'c2'], 'fresh → first N in order');
  assert.deepEqual(selectPendingRoots(members, terminal, candidates, 0, 4), [], 'N=0 → none');

  // resumed: c1 fully done (terminal stage reached) is skipped;
  // c2 entry done BUT a descendant still outstanding → re-selected; c3 fresh.
  markWorkItem('sel-a', 'c1', 'success', { rootKey: 'c1' });
  markWorkItem('sel-b', 'c1-child', 'success', { rootKey: 'c1' });
  markWorkItem('sel-a', 'c2', 'success', { rootKey: 'c2' });
  markWorkItem('sel-b', 'c2-child', 'failed', { rootKey: 'c2', attempts: 1 }); // retryable → outstanding
  assert.deepEqual(
    selectPendingRoots(members, terminal, candidates, 2, 4),
    ['c2', 'c3'],
    'resumed → skips fully-done c1, re-selects c2 (outstanding descendant), then c3',
  );

  // a stuck descendant (failed past minAttempts) does NOT keep a root pending
  markWorkItem('sel-a', 'c4', 'success', { rootKey: 'c4' });
  markWorkItem('sel-b', 'c4-child', 'failed', { rootKey: 'c4', attempts: 4 }); // exhausted → done
  assert.deepEqual(selectPendingRoots(members, terminal, ['c4'], 5, 4), [], 'root with only exhausted descendants is done');

  // N larger than the pending count → all pending (no error)
  assert.deepEqual(selectPendingRoots(members, terminal, ['c2', 'c3', 'c5'], 99, 4), ['c2', 'c3', 'c5']);
}
console.log('  ✓ selectPendingRoots (fresh → first N · resumed skips done · N > pending → all)');

{
  // T163 regression: "pending" must be defined by propagation through the TERMINAL
  // stage, not merely past the entry stage. Three-stage pipeline:
  //   t163-entry (entry) → t163-mid → t163-term (terminal).
  syncJob({ name: 't163-entry', run: async () => {} });
  syncJob({ name: 't163-mid', run: async () => {} });
  syncJob({ name: 't163-term', run: async () => {} });
  const members = ['t163-entry', 't163-mid', 't163-term'];
  const terminal = ['t163-term'];

  // (1) THE BUG: entry succeeded, but NO row at any downstream/terminal stage
  // (models resolved-but-not-enriched). Pre-fix this looked "done" and was never
  // selected; it MUST now be pending.
  markWorkItem('t163-entry', 'rA', 'success', { rootKey: 'rA' });
  assert.deepEqual(
    selectPendingRoots(members, terminal, ['rA'], 5, 4),
    ['rA'],
    'entry-done with no downstream row → still pending (resolved-but-not-enriched)',
  );

  // (2) fully propagated: a done terminal row → NOT selected.
  markWorkItem('t163-entry', 'rB', 'success', { rootKey: 'rB' });
  markWorkItem('t163-mid', 'rB-m', 'success', { rootKey: 'rB' });
  markWorkItem('t163-term', 'rB-t', 'success', { rootKey: 'rB' });
  assert.deepEqual(selectPendingRoots(members, terminal, ['rB'], 5, 4), [], 'terminal-stage done → fully processed → not selected');

  // (3) an existing retryable-failed DOWNSTREAM row still makes the root pending
  // (preserve T094 behaviour).
  markWorkItem('t163-entry', 'rC', 'success', { rootKey: 'rC' });
  markWorkItem('t163-mid', 'rC-m', 'failed', { rootKey: 'rC', attempts: 1 }); // retryable
  assert.deepEqual(selectPendingRoots(members, terminal, ['rC'], 5, 4), ['rC'], 'retryable downstream row → pending');

  // (4) EDGE CASE — unprogressable/stuck root must NOT be re-selected forever:
  // entry succeeded, a MIDDLE stage failed past the budget (can never reach the
  // terminal), no retryable work left → treated as done.
  markWorkItem('t163-entry', 'rD', 'success', { rootKey: 'rD' });
  markWorkItem('t163-mid', 'rD-m', 'failed', { rootKey: 'rD', attempts: 4 }); // exhausted
  assert.deepEqual(selectPendingRoots(members, terminal, ['rD'], 5, 4), [], 'stuck-below-terminal root → done, not perpetually pending');

  // (4b) likewise a root IGNORED at a downstream stage (parked) is done, not pending.
  markWorkItem('t163-entry', 'rE', 'success', { rootKey: 'rE' });
  markWorkItem('t163-mid', 'rE-m', 'ignored', { rootKey: 'rE' });
  assert.deepEqual(selectPendingRoots(members, terminal, ['rE'], 5, 4), [], 'ignored-downstream root → done, not pending');

  // ordering across a mixed set: only the genuinely-pending roots, in input order.
  assert.deepEqual(
    selectPendingRoots(members, terminal, ['rA', 'rB', 'rC', 'rD', 'rE'], 99, 4),
    ['rA', 'rC'],
    'mixed set → only the un-propagated-but-progressable roots selected',
  );
}
console.log('  ✓ selectPendingRoots T163 (terminal-propagation pending semantics + unprogressable edge case)');

{
  // createWorkflowRun persists run_limit + selected_roots; getWorkflowRunRoots reads them back
  syncJob({ name: 'lim-x', run: async () => {} });
  syncWorkflow({ name: 'lim-wf', jobs: [{ job: 'lim-x' }] });
  const limited = createWorkflowRun('lim-wf', 'manual', 2, ['c1', 'c2']);
  assert.equal(getWorkflowRun(limited)?.run_limit, 2, 'run_limit persisted');
  assert.deepEqual(getWorkflowRunRoots(limited), ['c1', 'c2'], 'selected_roots round-trips as an array');
  finishWorkflowRun(limited, 'success');

  const unlimited = createWorkflowRun('lim-wf', 'manual');
  assert.equal(getWorkflowRun(unlimited)?.run_limit, null, 'unlimited run → run_limit null');
  assert.equal(getWorkflowRunRoots(unlimited), null, 'unlimited run → no allowlist (null)');
  finishWorkflowRun(unlimited, 'success');
  assert.equal(getWorkflowRunRoots('no-such-run'), null, 'unknown run → null');
}
console.log('  ✓ createWorkflowRun persists run_limit/selected_roots; getWorkflowRunRoots reads them');

{
  // FAN-OUT FIXTURE: one selected root must run ALL its descendants while an
  // unselected root runs nothing. Simulates what the framework + jobs do — the
  // child's allowlist set + rootAllowed gate, with root_key propagating through
  // two fan-out stages (A: root→3 children, B: each child→2 grandchildren).
  syncJob({ name: 'fan-a', run: async () => {} });
  syncJob({ name: 'fan-b', run: async () => {} });
  const members = ['fan-a', 'fan-b'];
  const roots = ['R1', 'R2'];

  // limit = 1 → select R1 only (terminal stage = fan-b)
  const selected = selectPendingRoots(members, ['fan-b'], roots, 1, 4);
  assert.deepEqual(selected, ['R1']);
  const allow = new Set(selected);
  const rootAllowed = (r: string) => allow.has(r); // limited run → set is non-null

  // Stage A: for each root, if allowed, fan out to 3 children carrying the root.
  for (const r of roots) {
    if (!rootAllowed(r)) continue;
    for (let i = 1; i <= 3; i++) markWorkItem('fan-a', `${r}-k${i}`, 'success', { rootKey: r, parentKey: r, parentJob: 'fan-a' });
  }
  // Stage B: read A's children, keep those whose ROOT is allowed, fan each to 2.
  for (const r of roots) {
    for (let i = 1; i <= 3; i++) {
      const childKey = `${r}-k${i}`;
      const childRow = getWorkItem('fan-a', childKey);
      if (!childRow) continue; // A never produced it (root not selected)
      if (!rootAllowed(childRow.root_key!)) continue;
      for (let j = 1; j <= 2; j++) {
        markWorkItem('fan-b', `${childKey}-g${j}`, 'success', { parentKey: childKey, parentJob: 'fan-a' });
      }
    }
  }

  // R1: 3 children in A + 6 grandchildren in B, ALL carrying root_key R1.
  const aR1 = ['R1-k1', 'R1-k2', 'R1-k3'];
  for (const k of aR1) assert.equal(getWorkItem('fan-a', k)?.root_key, 'R1', `${k} descends from R1`);
  let grandCount = 0;
  for (const k of aR1) for (let j = 1; j <= 2; j++) {
    const g = getWorkItem('fan-b', `${k}-g${j}`);
    assert.ok(g, `grandchild ${k}-g${j} ran`);
    assert.equal(g?.root_key, 'R1', 'grandchild inherited root R1 through two fan-out stages');
    grandCount++;
  }
  assert.equal(grandCount, 6, 'all 6 descendants of the selected root ran');

  // R2 (not selected) produced NOTHING at any stage.
  assert.equal(getWorkItem('fan-a', 'R2-k1'), undefined, 'unselected root has no stage-A descendants');
  assert.equal(getWorkItem('fan-b', 'R2-k1-g1'), undefined, 'unselected root has no stage-B descendants');
}
console.log('  ✓ run-limit fan-out: ALL descendants of the selected root run; unselected root runs nothing');

// ── service limit overrides: persistence + reconcile across code-sync (T018, T465) ──
// The Services page can override a service's rate/quota/timeout. The override must
// persist AND survive a later code-sync (same reconcile as the user-owned `enabled`
// flag), while a service the user hasn't touched still tracks the code default.
{
  // seed from code
  syncService({ name: 't-lim', description: 'orig', ratePerMinute: 10, dailyCap: 100, monthlyCap: 1000, timeoutMs: 60_000, paid: true });
  let row = getServiceRow('t-lim');
  assert.equal(row?.rate_per_minute, 10);
  assert.equal(row?.timeout_ms, 60_000, 'timeoutMs seeds timeout_ms on fresh sync');
  assert.equal(row?.limits_overridden, 0, 'fresh sync is not an override');

  // user override → persisted + flag flips
  const updated = updateServiceLimits('t-lim', { rate_per_minute: 3, daily_cap: 30, monthly_cap: 300, timeout_ms: 90_000 });
  assert.equal(updated?.rate_per_minute, 3);
  assert.equal(updated?.daily_cap, 30);
  assert.equal(updated?.monthly_cap, 300);
  assert.equal(updated?.timeout_ms, 90_000);
  assert.equal(updated?.limits_overridden, 1, 'override sets the flag');

  // a later code-sync with DIFFERENT code defaults must NOT clobber the override,
  // but description/paid (code-owned) still refresh.
  syncService({ name: 't-lim', description: 'changed', ratePerMinute: 99, dailyCap: 999, monthlyCap: 9999, timeoutMs: 999_000, paid: false });
  row = getServiceRow('t-lim');
  assert.equal(row?.rate_per_minute, 3, 'code-sync preserves user rate override');
  assert.equal(row?.daily_cap, 30, 'code-sync preserves user daily override');
  assert.equal(row?.monthly_cap, 300, 'code-sync preserves user monthly override');
  assert.equal(row?.timeout_ms, 90_000, 'code-sync preserves user timeout override');
  assert.equal(row?.description, 'changed', 'description is code-owned, refreshed');
  assert.equal(row?.paid, 0, 'paid is code-owned, refreshed');

  // null clears a limit (no throttle / no cap / no timeout override)
  updateServiceLimits('t-lim', { rate_per_minute: null, daily_cap: null, monthly_cap: 50, timeout_ms: null });
  row = getServiceRow('t-lim');
  assert.equal(row?.rate_per_minute, null);
  assert.equal(row?.daily_cap, null);
  assert.equal(row?.monthly_cap, 50);
  assert.equal(row?.timeout_ms, null);

  // a non-overridden service keeps tracking the code default across re-sync
  syncService({ name: 't-noov', ratePerMinute: 5 });
  syncService({ name: 't-noov', ratePerMinute: 7 });
  assert.equal(getServiceRow('t-noov')?.rate_per_minute, 7, 'untouched service follows code default');
  assert.equal(getServiceRow('t-noov')?.timeout_ms, null, 'no timeoutMs in the def leaves timeout_ms null');

  // updating a service that doesn't exist is a no-op (no row created)
  assert.equal(updateServiceLimits('t-nope', { rate_per_minute: 1, daily_cap: null, monthly_cap: null, timeout_ms: null }), undefined);
  assert.equal(getServiceRow('t-nope'), undefined);
}
console.log('  ✓ service limit override persists + survives code-sync (reconciled like enabled)');

// ── service `category` is manifest-owned only — always tracks code, no override (T305) ──
{
  syncService({ name: 't-cat-a', category: 'cli-tool', paid: false });
  syncService({ name: 't-cat-b', paid: false }); // no category set

  assert.equal(getServiceRow('t-cat-a')?.category, 'cli-tool', 'category matches manifest value');
  assert.equal(getServiceRow('t-cat-b')?.category, 'uncategorized', 'omitted category falls back to uncategorized');

  const listed = listServices();
  assert.equal(listed.find((s) => s.name === 't-cat-a')?.category, 'cli-tool');
  assert.equal(listed.find((s) => s.name === 't-cat-b')?.category, 'uncategorized');

  // re-sync with a DIFFERENT category value must update it — unlike rate/daily/monthly
  // caps, category has no `_overridden` column and no preservation behavior.
  syncService({ name: 't-cat-a', category: 'api', paid: false });
  assert.equal(getServiceRow('t-cat-a')?.category, 'api', 'category always tracks the latest manifest value');
}
console.log('  ✓ service category is manifest-owned, always refreshed on sync (T305)');

// ── service `rateLimitSource` is manifest-owned only — always tracks code, no override (T449) ──
{
  syncService({ name: 't-rls-a', rateLimitSource: 'documented at https://example.com/docs', paid: false });
  syncService({ name: 't-rls-b', paid: false }); // no rateLimitSource set

  assert.equal(
    getServiceRow('t-rls-a')?.rate_limit_source,
    'documented at https://example.com/docs',
    'rate_limit_source matches manifest value',
  );
  assert.equal(getServiceRow('t-rls-b')?.rate_limit_source, '', 'omitted rateLimitSource falls back to empty string');

  const listed = listServices();
  assert.equal(listed.find((s) => s.name === 't-rls-a')?.rate_limit_source, 'documented at https://example.com/docs');
  assert.equal(listed.find((s) => s.name === 't-rls-b')?.rate_limit_source, '');

  // re-sync with a DIFFERENT rateLimitSource must update it — no `_overridden` column, no
  // preservation behavior, same as category.
  syncService({ name: 't-rls-a', rateLimitSource: 'empirically tuned', paid: false });
  assert.equal(
    getServiceRow('t-rls-a')?.rate_limit_source,
    'empirically tuned',
    'rate_limit_source always tracks the latest manifest value',
  );
}
console.log('  ✓ service rateLimitSource is manifest-owned, always refreshed on sync (T449)');

// ── callService enforces the OVERRIDE, not just the code default (T018) ──
// A tighter user override must take effect: lowering the monthly quota below the
// code default makes callService soft-fail earlier.
{
  registerService({ name: 't-lim-enf', monthlyCap: 100, paid: true });
  syncService({ name: 't-lim-enf', monthlyCap: 100, paid: true });
  updateServiceLimits('t-lim-enf', { rate_per_minute: null, daily_cap: null, monthly_cap: 1, timeout_ms: null });

  let calls = 0;
  await callService('t-lim-enf', async () => { calls++; }); // 1st call → recorded
  assert.equal(calls, 1);
  await assert.rejects(
    () => callService('t-lim-enf', async () => { calls++; }),
    (e) => e instanceof QuotaExceededError && e.window === 'monthly' && e.cap === 1,
    'override monthly cap of 1 enforced (code default was 100)',
  );
  assert.equal(calls, 1, 'the over-quota call never ran fn');
}
console.log('  ✓ callService enforces a user limit override over the code default');


// ── T112: no-forward-progress stop condition for repeatUntilStable ──
// A genuinely-unfindable item frozen below maxAttempts is counted retryable every
// cycle yet never advances; the loop must detect "this cycle changed nothing" and
// stop instead of spinning to maxCycles.
{
  for (const n of ['p-find', 'p-fetch']) syncJob({ name: n, run: async () => {} });
  const members = ['p-find', 'p-fetch'];
  const MIN = 4;

  // pure decision helper: first cycle (no prev) is never "no progress"
  assert.equal(noForwardProgress(null, { items: 1, attempts: 2, retryable: 1 }), false);

  // a real attempt landed (one success), nothing retryable left
  markWorkItem('p-find', 'good-1', 'success', { attempts: 1 });
  // one genuinely-unfindable item, frozen below maxAttempts → retryable forever
  markWorkItem('p-find', 'amouage-jubilation-40', 'failed', { attempts: 2, detail: { error: 'no Fragrantica page found' } });

  const sigA = workflowProgressSignature(members, MIN);
  assert.equal(sigA.items, 2, 'two ledger rows');
  assert.equal(sigA.attempts, 3, 'attempts summed (1 + 2)');
  assert.equal(sigA.retryable, 1, 'the frozen failed item is retryable');

  // a cycle that re-runs but advances NOTHING produces an identical signature →
  // noForwardProgress is true (this is what stops the loop early).
  const sigB = workflowProgressSignature(members, MIN);
  assert.deepEqual(sigB, sigA, 'unchanged cycle → identical signature');
  assert.equal(noForwardProgress(sigA, sigB), true, 'no work advanced → stop early');

  // but if an item actually advances (its attempts increment), it is NOT a stop:
  markWorkItem('p-find', 'amouage-jubilation-40', 'failed', { attempts: 3, detail: { error: 'no Fragrantica page found' } });
  const sigC = workflowProgressSignature(members, MIN);
  assert.equal(sigC.attempts, 4, 'attempts advanced (2 → 3)');
  assert.equal(noForwardProgress(sigB, sigC), false, 'a real re-attempt is forward progress → keep cycling');

  // once the item exhausts its retry budget it stops being retryable (drops out
  // naturally), so the loop ends via the retryable===0 / dropped-count path.
  markWorkItem('p-find', 'amouage-jubilation-40', 'failed', { attempts: MIN });
  const sigD = workflowProgressSignature(members, MIN);
  assert.equal(sigD.retryable, 0, 'exhausted item no longer retryable');
  // retryable dropped vs sigC → not a no-progress stop (genuine progress)
  assert.equal(noForwardProgress(sigC, sigD), false, 'retryable dropped → progress, not a stall');
}
console.log('  ✓ T112 no-forward-progress: signature + stop decision (frozen item halts cycling, real attempts continue)');

// ── T112: deterministic latest-run-per-stage ordering (status-flicker fix) ──
// During fast repeatUntilStable cycling two runs of the same job can share a
// second; listRunsForWorkflowRun must order by (started_at, rowid) so the genuinely
// latest run sorts last and the dashboard's last-write-wins status is correct.
{
  syncJob({ name: 'flick-a', run: async () => {} });
  syncWorkflow({ name: 'flick-wf', jobs: [{ job: 'flick-a' }] });
  const wr = createWorkflowRun('flick-wf', 'manual');

  // cycle 1: a settled (success) run, then cycle 2: a fresh still-running run.
  const older = createRun('flick-a', 'workflow', 1, wr);
  finishRun(older, 'success', { exitCode: 0 });
  const newer = createRun('flick-a', 'workflow', 2, wr); // running

  // Force BOTH started_at to the SAME timestamp so ordering MUST fall back to the
  // rowid tiebreaker (reproduces the colliding-second flicker deterministically).
  db.prepare("UPDATE runs SET started_at = '2026-06-23 02:00:00' WHERE id IN (?, ?)").run(older, newer);

  const members = listRunsForWorkflowRun(wr);
  const last = members[members.length - 1];
  assert.equal(last.id, newer, 'the newer (higher-rowid) run sorts last despite the tied timestamp');
  assert.equal(last.status, 'running', 'so the latest-per-stage status is the running run, not the stale success');

  // mirror the dashboard derivation (last write wins) to prove no false "succeeded"
  const statusByJob: Record<string, string> = {};
  for (const r of members) statusByJob[r.job_name] = r.status;
  assert.equal(statusByJob['flick-a'], 'running', 'dashboard status derivation picks the running run');
}
console.log('  ✓ T112 status flicker: listRunsForWorkflowRun orders by (started_at, rowid) so latest stage status is correct');

// ── T139: run-scoped work_item_runs linkage recording + workflowHasRunLinkage ──
// markWorkItem records WHICH workflow run advanced each item (from an explicit
// workflowRunId here; in production from LOCALJOBS_WORKFLOW_RUN_ID), keyed by the
// resolved root_key. workflowHasRunLinkage distinguishes a workflow that has ever
// recorded linkage from a fresh one with none.
{
  syncJob({ name: 't139-first', run: async () => {} });
  syncJob({ name: 't139-last', run: async () => {} });
  syncWorkflow({ name: 't139-wf', jobs: [{ job: 't139-first' }, { job: 't139-last', dependsOn: ['t139-first'] }] });

  const runA = createWorkflowRun('t139-wf', 'manual');

  // Run A advances roots r1, r2 through both stages.
  markWorkItem('t139-first', 'r1', 'success', { workflowRunId: runA });
  markWorkItem('t139-last', 'r1', 'success', { rootKey: 'r1', workflowRunId: runA, detail: { name: 'One' } });
  markWorkItem('t139-first', 'r2', 'success', { workflowRunId: runA });
  markWorkItem('t139-last', 'r2', 'success', { rootKey: 'r2', workflowRunId: runA });

  // 1. linkage rows recorded under the right run, keyed by the resolved root_key
  const linkA = db.prepare('SELECT DISTINCT root_key FROM work_item_runs WHERE workflow_run_id = ? ORDER BY root_key')
    .all(runA) as { root_key: string }[];
  assert.deepEqual(linkA.map((r) => r.root_key), ['r1', 'r2'], 'run A linkage holds exactly its two roots');

  // 2. NO linkage row when there is no run id (a standalone / non-workflow mark)
  markWorkItem('t139-first', 'standalone', 'success', { workflowRunId: null });
  const none = db.prepare("SELECT COUNT(*) AS n FROM work_item_runs WHERE item_key = 'standalone'").get() as { n: number };
  assert.equal(none.n, 0, 'a null-run mark records no linkage row');

  // 3. workflowHasRunLinkage distinguishes a workflow with linkage from a fresh one
  assert.equal(workflowHasRunLinkage('t139-wf'), true, 'workflow with linkage → true');
  syncWorkflow({ name: 't139-fresh', jobs: [{ job: 't139-first' }] });
  assert.equal(workflowHasRunLinkage('t139-fresh'), false, 'workflow with no runs/linkage → false');
}
console.log('  ✓ T139 run-scoped linkage: work_item_runs records which run advanced each item; workflowHasRunLinkage reflects it');

// ── stageIoLists: decoupled inputs/outputs, no root_key collapsing (stock-digest) ──
// stageIoLists must show EVERY output row a stage recorded this run — even when
// several of them share the same root_key (a genuine many-to-one aggregation,
// exactly stock-digest's stock-sector-lookup shape).
{
  syncJob({ name: 'sio-a', run: async () => {} });
  syncJob({ name: 'sio-b', run: async () => {} });
  syncJob({ name: 'sio-c', run: async () => {} });
  syncWorkflow({
    name: 'sio-wf',
    jobs: [
      { job: 'sio-a' },
      { job: 'sio-b', dependsOn: ['sio-a'] },
      { job: 'sio-c', dependsOn: ['sio-a', 'sio-b'] },
    ],
  });

  const runS = createWorkflowRun('sio-wf', 'manual');

  // sio-a: one combined row (mirrors stock-portfolio-snapshot's single week row).
  markWorkItem('sio-a', 'week-1', 'success', { workflowRunId: runS, detail: { name: 'Snapshot' } });

  // sio-b: THREE rows, all sharing the SAME rootKey (mirrors stock-sector-lookup's
  // per-ticker rows all rooted at the shared week key) — a genuine fan-out that a
  // root-keyed join would collapse to just one.
  markWorkItem('sio-b', 'AAA', 'success', { rootKey: 'week-1', workflowRunId: runS, detail: { name: 'AAA sector' } });
  markWorkItem('sio-b', 'BBB', 'success', { rootKey: 'week-1', workflowRunId: runS, detail: { name: 'BBB sector' } });
  markWorkItem('sio-b', 'CCC', 'failed', { rootKey: 'week-1', workflowRunId: runS, detail: { name: 'CCC sector' } });

  // sio-c: one combined row (mirrors stock-digest-build's single week row).
  markWorkItem('sio-c', 'week-1', 'success', { rootKey: 'week-1', workflowRunId: runS, detail: { name: 'Report' } });

  // sio-b's view: input = sio-a's one row; output = ALL THREE of its own rows, unpaired.
  const bLists = stageIoLists(['sio-b'], ['sio-a'], runS);
  assert.equal(bLists.inputs.length, 1, 'sio-b input is sio-a\'s single combined row');
  assert.equal(bLists.inputs[0].itemKey, 'week-1');
  assert.equal(bLists.outputs.length, 3, 'sio-b output shows ALL 3 of its own rows — no root_key collapsing');
  assert.deepEqual(bLists.outputs.map((o) => o.itemKey).sort(), ['AAA', 'BBB', 'CCC']);
  assert.deepEqual(bLists.outputs.map((o) => o.status).sort(), ['failed', 'success', 'success']);

  // sio-c's view (fan-in: two predecessors): input = sio-a's row + all 3 of sio-b's rows.
  const cLists = stageIoLists(['sio-c'], ['sio-a', 'sio-b'], runS);
  assert.equal(cLists.inputs.length, 4, 'sio-c input is the union of BOTH predecessors\' rows this run');
  assert.equal(cLists.outputs.length, 1, 'sio-c output is its own single combined row');
  assert.equal(cLists.outputs[0].itemKey, 'week-1');

  // sio-a's view (root stage): no predecessors → empty input list.
  const aLists = stageIoLists(['sio-a'], [], runS);
  assert.equal(aLists.inputs.length, 0, 'a root stage has no inputs');
  assert.equal(aLists.outputs.length, 1);

  // A different run sees only its own rows (run-scoped, via the same work_item_runs linkage).
  const runS2 = createWorkflowRun('sio-wf', 'manual');
  markWorkItem('sio-a', 'week-2', 'success', { workflowRunId: runS2 });
  const bListsOtherRun = stageIoLists(['sio-b'], ['sio-a'], runS2);
  assert.equal(bListsOtherRun.inputs.length, 1);
  assert.equal(bListsOtherRun.inputs[0].itemKey, 'week-2');
  assert.equal(bListsOtherRun.outputs.length, 0, 'sio-b recorded nothing in run S2');

  // T383: multiple job names on the OUTPUT side — a parallel DAG wave's union, not a pairing.
  // sio-b and sio-c both wrote rows this run; requesting both as outputJobNames must return
  // the union of both, not just the first.
  const multiOutputLists = stageIoLists(['sio-b', 'sio-c'], ['sio-a'], runS);
  assert.equal(multiOutputLists.outputs.length, 4, 'outputs is the union of sio-b (3 rows) and sio-c (1 row)');
  assert.deepEqual(
    multiOutputLists.outputs.map((o) => o.jobName).sort(),
    ['sio-b', 'sio-b', 'sio-b', 'sio-c'],
    'union includes rows from BOTH jobs, not just one',
  );
  assert.deepEqual(multiOutputLists.outputs.map((o) => o.itemKey).sort(), ['AAA', 'BBB', 'CCC', 'week-1']);
}
console.log('  ✓ stageIoLists: decoupled input/output lists show every row a stage recorded, no root_key collapsing');

// ── T615: a job's own `detail.kind === 'input-sample'` rows are routed to
// Inputs, NOT Outputs — a recommender branch job records both its own
// per-suggestion output rows AND (separately) the exact owned items it put in
// its Claude prompt, under the SAME job name; the branch's predecessor's rows
// are NOT its true input, so the branch's own input-sample rows must surface
// as an ADDITIONAL input source instead. ──
{
  syncJob({ name: 'sio-branch', run: async () => {} });
  syncJob({ name: 'sio-snapshot', run: async () => {} });
  syncWorkflow({
    name: 'sio-input-sample-wf',
    jobs: [
      { job: 'sio-snapshot' },
      { job: 'sio-branch', dependsOn: ['sio-snapshot'] },
    ],
  });
  const runIS = createWorkflowRun('sio-input-sample-wf', 'manual');

  // Predecessor's own row this run (the branch's snapshot dependency).
  markWorkItem('sio-snapshot', 'snap-1', 'success', { workflowRunId: runIS, detail: { name: 'Snapshot' } });

  // The branch's per-suggestion OUTPUT rows (T600 shape — no `kind`).
  markWorkItem('sio-branch', '2026-07-16::0', 'success', { workflowRunId: runIS, detail: { title: 'Suggested Film A' } });
  markWorkItem('sio-branch', '2026-07-16::1', 'success', { workflowRunId: runIS, detail: { title: 'Suggested Film B' } });

  // The branch's own input-sample rows — the EXACT items it put in its prompt (T615).
  markWorkItem('sio-branch', '2026-07-16::input::0', 'success', { workflowRunId: runIS, detail: { kind: 'input-sample', id: 'r1', title: 'Owned Film A' } });
  markWorkItem('sio-branch', '2026-07-16::input::1', 'success', { workflowRunId: runIS, detail: { kind: 'input-sample', id: 'r2', title: 'Owned Film B' } });

  const branchLists = stageIoLists(['sio-branch'], ['sio-snapshot'], runIS);

  // Outputs: ONLY the 2 per-suggestion rows — input-sample rows excluded.
  assert.equal(branchLists.outputs.length, 2, 'outputs excludes the branch\'s own input-sample rows');
  assert.deepEqual(
    branchLists.outputs.map((o) => o.itemKey).sort(),
    ['2026-07-16::0', '2026-07-16::1'],
    'outputs is exactly the 2 per-suggestion rows',
  );
  for (const o of branchLists.outputs) {
    const detail = o.detail as { kind?: string } | null;
    assert.notEqual(detail?.kind, 'input-sample', 'no input-sample row leaked into outputs');
  }

  // Inputs: the predecessor's 1 row PLUS the branch's own 2 input-sample rows (3 total).
  assert.equal(branchLists.inputs.length, 3, 'inputs = predecessor rows + the branch\'s own input-sample rows');
  assert.deepEqual(
    branchLists.inputs.map((i) => i.itemKey).sort(),
    ['2026-07-16::input::0', '2026-07-16::input::1', 'snap-1'],
    'inputs includes both the predecessor row and the branch\'s self-recorded input-sample rows',
  );
  const inputSampleRows = branchLists.inputs.filter((i) => i.jobName === 'sio-branch');
  assert.equal(inputSampleRows.length, 2, 'both input-sample rows attributed to the branch\'s own job name');
  assert.deepEqual(
    inputSampleRows.map((i) => (i.detail as { id?: string }).id).sort(),
    ['r1', 'r2'],
    'input-sample rows carry the exact recorded ids',
  );
}
console.log('  ✓ stageIoLists: a job\'s own detail.kind="input-sample" rows surface as Inputs, never Outputs (T615)');

// T210 — bulk-ignore resurface semantics: only the exact supplied keys are ignored;
// a NEW key for the same logical "collection" surfaces fresh.
{
  const JOB = 't210-notify';
  syncJob({ name: JOB, run: async () => {} });

  // Simulate 3 items in a collection being notified (success).
  markWorkItem(JOB, 'col:1', 'success');
  markWorkItem(JOB, 'col:2', 'success');
  markWorkItem(JOB, 'col:3', 'success');

  // Owner dismisses the whole collection via bulk-ignore.
  const affected = ignoreSurfacedItems(JOB, ['col:1', 'col:2', 'col:3']);
  assert.equal(affected, 3, 'ignoreSurfacedItems returns 3 for 3 keys');

  // All three are now ignored.
  assert.ok(isWorkItemDone(JOB, 'col:1', 1), 'col:1 is done (ignored)');
  assert.ok(isWorkItemDone(JOB, 'col:2', 1), 'col:2 is done (ignored)');
  assert.ok(isWorkItemDone(JOB, 'col:3', 1), 'col:3 is done (ignored)');
  const keys = ignoredItemKeys(JOB);
  assert.ok(keys.has('col:1') && keys.has('col:2') && keys.has('col:3'), 'all three appear in ignoredItemKeys');

  // A NEW item key for the same collection is NOT affected by the bulk-ignore.
  assert.ok(!isWorkItemDone(JOB, 'col:4', 1), 'col:4 (new gap) is NOT treated as done');
  assert.ok(!keys.has('col:4'), 'col:4 does NOT appear in ignoredItemKeys');

  // Idempotency: re-ignoring the same keys is a no-op (still = 3 rows changed).
  const idempotent = ignoreSurfacedItems(JOB, ['col:1', 'col:2', 'col:3']);
  assert.equal(idempotent, 3, 'ignoreSurfacedItems is idempotent (ON CONFLICT upsert)');

  // Empty array returns 0.
  assert.equal(ignoreSurfacedItems(JOB, []), 0, 'empty key array returns 0');
}
console.log('  ✓ T210 ignoreSurfacedItems: bulk-dismiss ignores only supplied keys, new keys surface fresh');

// T391 — unignoreSurfacedItem: deletes an ignored ledger row (treated as brand-new
// afterwards); no-op on a non-ignored or absent key.
{
  const JOB = 't391-notify';
  syncJob({ name: JOB, run: async () => {} });

  markWorkItem(JOB, 'gap:1', 'success');
  ignoreSurfacedItem(JOB, 'gap:1');
  assert.ok(isWorkItemDone(JOB, 'gap:1', 1), 'gap:1 is done (ignored) before unignore');

  const removed = unignoreSurfacedItem(JOB, 'gap:1');
  assert.equal(removed, 1, 'unignoreSurfacedItem removes the ignored row');
  assert.ok(!isWorkItemDone(JOB, 'gap:1', 1), 'gap:1 is treated as brand-new after unignore');
  assert.ok(!ignoredItemKeys(JOB).has('gap:1'), 'gap:1 no longer appears in ignoredItemKeys');

  // No-op on a non-ignored row (e.g. a plain success row).
  markWorkItem(JOB, 'gap:2', 'success');
  assert.equal(unignoreSurfacedItem(JOB, 'gap:2'), 0, 'no-op on a non-ignored row');
  assert.ok(isWorkItemDone(JOB, 'gap:2', 1), 'gap:2 is untouched (still success/done)');

  // No-op on an absent key.
  assert.equal(unignoreSurfacedItem(JOB, 'gap:absent'), 0, 'no-op on an absent key');
}
console.log('  ✓ T391 unignoreSurfacedItem: deletes ignored row, no-op otherwise');

// T454 — unignoreSurfacedItems: bulk-reverse a set of ignored ledger rows; a
// partial batch only removes the exact keys supplied and a never-ignored key is a
// no-op contributing 0 to the total.
{
  const JOB = 't454-notify';
  syncJob({ name: JOB, run: async () => {} });

  markWorkItem(JOB, 'gap:1', 'success');
  markWorkItem(JOB, 'gap:2', 'success');
  markWorkItem(JOB, 'gap:3', 'success');
  ignoreSurfacedItems(JOB, ['gap:1', 'gap:2', 'gap:3']);
  assert.ok(isWorkItemDone(JOB, 'gap:1', 1) && isWorkItemDone(JOB, 'gap:2', 1) && isWorkItemDone(JOB, 'gap:3', 1));

  // Un-ignore a subset (gap:1, gap:2) — exactly those rows are removed; gap:3 untouched.
  const removed = unignoreSurfacedItems(JOB, ['gap:1', 'gap:2']);
  assert.equal(removed, 2, 'unignoreSurfacedItems removes exactly the 2 supplied keys');
  assert.ok(!isWorkItemDone(JOB, 'gap:1', 1), 'gap:1 is treated as brand-new after unignore');
  assert.ok(!isWorkItemDone(JOB, 'gap:2', 1), 'gap:2 is treated as brand-new after unignore');
  assert.ok(isWorkItemDone(JOB, 'gap:3', 1), 'gap:3 is left untouched (still ignored)');
  assert.ok(ignoredItemKeys(JOB).has('gap:3') && !ignoredItemKeys(JOB).has('gap:1') && !ignoredItemKeys(JOB).has('gap:2'));

  // A key that was never ignored is a no-op, contributing 0 to the count.
  markWorkItem(JOB, 'gap:4', 'success');
  const noop = unignoreSurfacedItems(JOB, ['gap:4']);
  assert.equal(noop, 0, 'un-ignoring a never-ignored key is a no-op');
  assert.ok(isWorkItemDone(JOB, 'gap:4', 1), 'gap:4 (plain success, never ignored) is untouched');

  // Empty array returns 0.
  assert.equal(unignoreSurfacedItems(JOB, []), 0, 'empty key array returns 0');
}
console.log('  ✓ T454 unignoreSurfacedItems: bulk-reverses only the supplied keys, no-op on never-ignored keys');

// T404 — ignoreSurfacedItem accepts an optional `detail` and never clobbers an
// existing non-null detail when the arg is omitted; ignoredWorkItemDetails reads
// them back scoped to one job name.
{
  const JOB = 't404-recs';
  syncJob({ name: JOB, run: async () => {} });

  // Fresh ignore with detail → detail stored.
  ignoreSurfacedItem(JOB, 'rec:1', { title: 'Fresh Ignore', year: 2020 });
  const details1 = ignoredWorkItemDetails(JOB);
  const row1 = details1.find((d) => d.itemKey === 'rec:1');
  assert.deepEqual(row1?.detail, { title: 'Fresh Ignore', year: 2020 }, 'fresh ignore stores the passed detail');

  // Ignoring an already-`success` row with existing detail, calling with no detail
  // arg → prior detail preserved unchanged.
  markWorkItem(JOB, 'rec:2', 'success', { detail: { name: 'Existing Rec (lens)', markdown: '/tmp/x.md' } });
  ignoreSurfacedItem(JOB, 'rec:2'); // no detail arg
  const details2 = ignoredWorkItemDetails(JOB);
  const row2 = details2.find((d) => d.itemKey === 'rec:2');
  assert.deepEqual(row2?.detail, { name: 'Existing Rec (lens)', markdown: '/tmp/x.md' }, 'omitted detail arg preserves the prior non-null detail');

  console.log('  ✓ T404 ignoreSurfacedItem: optional detail stored on fresh ignore, preserved when omitted');
}

// T258 — noop detection helpers: root-with-skipped not re-selected,
// hasJobAdvancedAnyItem, workflowRunAdvancedAnyItem, setRunNoop.
{
  // Jobs + workflow for T258 tests.
  const FIRST_JOB = 't258-first';
  const SECOND_JOB = 't258-second';
  syncJob({ name: FIRST_JOB, run: async () => {} });
  syncJob({ name: SECOND_JOB, run: async () => {} });
  syncWorkflow({ name: 't258-wf', jobs: [{ job: FIRST_JOB }, { job: SECOND_JOB, dependsOn: [FIRST_JOB] }] });

  // ── 1. selectPendingRoots: a root with only 'skipped' items is NOT re-selected ──
  // Mark r1 with 'skipped' (quota soft-stop) in the first stage.
  markWorkItem(FIRST_JOB, 'r1', 'skipped', { rootKey: 'r1' });
  // Mark r2 with 'success' in the second (terminal) stage — fully done.
  markWorkItem(FIRST_JOB, 'r2', 'success', { rootKey: 'r2' });
  markWorkItem(SECOND_JOB, 'r2', 'success', { rootKey: 'r2' });
  // Mark r3 as genuinely pending (first stage done, second stage not started).
  markWorkItem(FIRST_JOB, 'r3', 'success', { rootKey: 'r3' });

  const candidates = ['r1', 'r2', 'r3'];
  const terminalJobs = [SECOND_JOB];
  const memberJobs = [FIRST_JOB, SECOND_JOB];
  const selected = selectPendingRoots(memberJobs, terminalJobs, candidates, 10, 4);

  assert.ok(!selected.includes('r1'), 'r1 (only skipped items) is NOT re-selected (T258)');
  assert.ok(!selected.includes('r2'), 'r2 (fully done through terminal stage) is not selected');
  assert.ok(selected.includes('r3'), 'r3 (pending downstream) IS selected');

  // ── 2. hasJobAdvancedAnyItem / workflowRunAdvancedAnyItem ──
  const wfRunId = createWorkflowRun('t258-wf', 'manual');

  // Nothing advanced yet → both false.
  assert.equal(hasJobAdvancedAnyItem(wfRunId, FIRST_JOB), false, 'hasJobAdvancedAnyItem false before any markWorkItem');
  assert.equal(workflowRunAdvancedAnyItem(wfRunId), false, 'workflowRunAdvancedAnyItem false before any markWorkItem');

  // Advance one item in FIRST_JOB.
  markWorkItem(FIRST_JOB, 'r3', 'success', { rootKey: 'r3', workflowRunId: wfRunId });
  assert.equal(hasJobAdvancedAnyItem(wfRunId, FIRST_JOB), true, 'hasJobAdvancedAnyItem true after markWorkItem');
  assert.equal(hasJobAdvancedAnyItem(wfRunId, SECOND_JOB), false, 'hasJobAdvancedAnyItem false for a different job that did nothing');
  assert.equal(workflowRunAdvancedAnyItem(wfRunId), true, 'workflowRunAdvancedAnyItem true after first job advanced');

  // ── 3. setRunNoop marks the run 'skipped' in the DB ──
  const memberRunId = createRun(SECOND_JOB, 'workflow', 1, wfRunId);
  finishRun(memberRunId, 'success', { exitCode: 0 });
  setRunNoop(memberRunId);
  const runs = listRunsForWorkflowRun(wfRunId);
  const noopRun = runs.find((r) => r.id === memberRunId);
  assert.equal(noopRun?.status, 'skipped', 'setRunNoop changes the run status to skipped');
}
console.log('  ✓ T258 noop detection: skipped items not re-selected, hasJobAdvancedAnyItem, workflowRunAdvancedAnyItem, setRunNoop');

// T336 — full-delete admin helpers: deleteWorkflowCompletely / deleteJobCompletely / deleteServiceCompletely.
{
  // Target workflow/job/service (to be deleted) + an untouched sibling (to prove scoping).
  syncJob({ name: 't336-target-job', run: async () => {} });
  syncJob({ name: 't336-other-job', run: async () => {} });
  syncWorkflow({ name: 't336-target-wf', jobs: [{ job: 't336-target-job' }] });
  syncWorkflow({ name: 't336-other-wf', jobs: [{ job: 't336-other-job' }] });
  syncService({ name: 't336-target-svc', ratePerMinute: 5, paid: false });
  syncService({ name: 't336-other-svc', ratePerMinute: 5, paid: false });

  // work_items + work_item_runs for the target job.
  const wfRunId = createWorkflowRun('t336-target-wf', 'manual');
  markWorkItem('t336-target-job', 'item-1', 'success', { workflowRunId: wfRunId });
  markWorkItem('t336-other-job', 'item-1', 'success');

  // runs + run_logs for the target job.
  const runId = createRun('t336-target-job', 'workflow', 1, wfRunId);
  addWorkflowLog(wfRunId, 'a log line for the target run');
  finishRun(runId, 'success', { exitCode: 0 });
  finishWorkflowRun(wfRunId, 'success');
  const otherWfRunId = createWorkflowRun('t336-other-wf', 'manual');
  const otherRunId = createRun('t336-other-job', 'workflow', 1, otherWfRunId);
  finishRun(otherRunId, 'success', { exitCode: 0 });
  finishWorkflowRun(otherWfRunId, 'success');

  // service_usage + service_consumers for the target service.
  recordServiceCall('t336-target-svc');
  recordServiceCall('t336-target-svc');
  recordServiceConsumer('t336-target-svc', 't336-target-job');
  recordServiceCall('t336-other-svc');
  recordServiceConsumer('t336-other-svc', 't336-other-job');

  // ── deleteWorkflowCompletely removes the workflow + its runs, leaves the sibling ──
  const wfResult = deleteWorkflowCompletely('t336-target-wf');
  assert.equal(wfResult.workflows, 1, 'workflows row deleted');
  assert.equal(wfResult.workflowJobs, 1, 'workflow_jobs row deleted');
  assert.equal(wfResult.workflowRuns, 1, 'workflow_runs row deleted');
  assert.equal(wfResult.workflowRunLogs, 1, 'workflow_run_logs row deleted');
  assert.equal(getWorkflow('t336-target-wf'), undefined, 'workflow gone');
  assert.equal(getWorkflowRun(wfRunId), undefined, 'workflow run gone');
  assert.ok(getWorkflow('t336-other-wf'), 'sibling workflow untouched');
  assert.ok(getWorkflowRun(otherWfRunId), 'sibling workflow run untouched');

  // ── deleteJobCompletely removes the job + its runs/work_items, leaves the sibling ──
  const jobResult = deleteJobCompletely('t336-target-job');
  assert.equal(jobResult.jobs, 1, 'jobs row deleted');
  assert.equal(jobResult.runs, 1, 'runs row deleted');
  assert.equal(jobResult.runLogs, 0, 'run_logs deleted (or already none for this run)');
  assert.equal(jobResult.workItems, 1, 'work_items row deleted');
  assert.equal(jobResult.workItemRuns, 1, 'work_item_runs row deleted');
  assert.equal(getJob('t336-target-job'), undefined, 'job gone');
  assert.equal(getWorkItem('t336-target-job', 'item-1'), undefined, 'work item gone');
  assert.ok(getJob('t336-other-job'), 'sibling job untouched');
  assert.ok(getWorkItem('t336-other-job', 'item-1'), 'sibling work item untouched');

  // ── deleteServiceCompletely removes the service + usage/consumers, leaves the sibling ──
  const svcResult = deleteServiceCompletely('t336-target-svc');
  assert.equal(svcResult.services, 1, 'services row deleted');
  assert.equal(svcResult.serviceConsumers, 1, 'service_consumers row deleted');
  assert.equal(svcResult.serviceUsage, 2, 'service_usage rows deleted');
  assert.equal(serviceCallsThisMonth('t336-target-svc'), 0, 'target service usage gone');
  assert.equal(listServiceConsumers('t336-target-svc').length, 0, 'target service consumers gone');
  assert.equal(serviceCallsThisMonth('t336-other-svc'), 1, 'sibling service usage untouched');
  assert.equal(listServiceConsumers('t336-other-svc').length, 1, 'sibling service consumers untouched');

  // ── idempotency: a second call on an already-deleted name is a no-op ──
  assert.deepEqual(
    deleteWorkflowCompletely('t336-target-wf'),
    { workflows: 0, workflowJobs: 0, workflowRuns: 0, workflowRunLogs: 0 },
    'deleteWorkflowCompletely no-op on second call',
  );
  assert.deepEqual(
    deleteJobCompletely('t336-target-job'),
    { jobs: 0, runs: 0, runLogs: 0, workItems: 0, workItemRuns: 0 },
    'deleteJobCompletely no-op on second call',
  );
  assert.deepEqual(
    deleteServiceCompletely('t336-target-svc'),
    { services: 0, serviceConsumers: 0, serviceUsage: 0 },
    'deleteServiceCompletely no-op on second call',
  );

  // Also no-op for a name that never existed.
  assert.deepEqual(
    deleteWorkflowCompletely('t336-never-existed'),
    { workflows: 0, workflowJobs: 0, workflowRuns: 0, workflowRunLogs: 0 },
    'deleteWorkflowCompletely no-op for unknown name',
  );
}
console.log('  ✓ T336 full-delete admin helpers: deleteWorkflowCompletely / deleteJobCompletely / deleteServiceCompletely (cross-table cleanup + idempotency)');

{
  // ── T352 deleteNullDetailSuccessItems: recover rows a bug wrongly marked success ──
  markWorkItem('t352-job', 'null-1', 'success', { detail: { name: 'null-1', industry: null } });
  markWorkItem('t352-job', 'null-2', 'success', { detail: { name: 'null-2', industry: null } });
  markWorkItem('t352-job', 'real-1', 'success', { detail: { name: 'real-1', industry: 'Technology' } });
  markWorkItem('t352-job', 'no-detail', 'success');
  markWorkItem('t352-other-job', 'null-3', 'success', { detail: { name: 'null-3', industry: null } });

  const removed = deleteNullDetailSuccessItems('t352-job', 'industry');
  assert.deepEqual(removed.sort(), ['null-1', 'null-2'], 'only null-industry rows for the target job are removed');
  assert.equal(isWorkItemDone('t352-job', 'null-1', 3), false, 'null-1 no longer done — will retry');
  assert.equal(isWorkItemDone('t352-job', 'null-2', 3), false, 'null-2 no longer done — will retry');
  assert.equal(isWorkItemDone('t352-job', 'real-1', 1), true, 'real-1 (non-null) untouched');
  assert.equal(isWorkItemDone('t352-job', 'no-detail', 1), true, 'no-detail row untouched');
  assert.equal(isWorkItemDone('t352-other-job', 'null-3', 3), true, 'a different job_name is untouched even with the same field/value');

  // Idempotent: a second call on the now-clean state removes nothing.
  assert.deepEqual(deleteNullDetailSuccessItems('t352-job', 'industry'), [], 'second call is a no-op');
}
console.log('  ✓ T352 deleteNullDetailSuccessItems: removes only null-field success rows for the given job, idempotent, leaves other jobs untouched');

{
  // ── T475: every override setter stamps its matching _overridden_at column ──
  syncService({ name: 't475-svc', description: 'd', ratePerMinute: 10, paid: false });
  assert.equal(getServiceRow('t475-svc')?.limits_overridden_at, null, 'not overridden initially → null timestamp');
  const svc = updateServiceLimits('t475-svc', { rate_per_minute: 1, daily_cap: null, monthly_cap: null, timeout_ms: null });
  assert.ok(svc?.limits_overridden_at, 'updateServiceLimits stamps limits_overridden_at');

  syncJob({ name: 't475-job', timeoutMs: 1000, run: async () => {} });
  assert.equal(getJob('t475-job')?.timeout_ms_overridden_at, null, 'not overridden initially → null timestamp');
  const job = updateJobTimeout('t475-job', 2000);
  assert.ok(job?.timeout_ms_overridden_at, 'updateJobTimeout stamps timeout_ms_overridden_at');

  syncWorkflow({ name: 't475-wf', schedule: '0 2 * * *', jobs: [{ job: 't-a' }] });
  assert.equal(getWorkflow('t475-wf')?.schedule_overridden_at, null, 'not overridden initially → null timestamp');
  const wfSched = updateWorkflowSchedule('t475-wf', '30 4 * * *');
  assert.ok(wfSched?.schedule_overridden_at, 'updateWorkflowSchedule stamps schedule_overridden_at');
  const wfConc = updateWorkflowConcurrency('t475-wf', 2);
  assert.ok(wfConc?.max_concurrency_overridden_at, 'updateWorkflowConcurrency stamps max_concurrency_overridden_at');
  const wfNotify = updateWorkflowNotifyEnabled('t475-wf', false);
  assert.ok(wfNotify?.notify_enabled_overridden_at, 'updateWorkflowNotifyEnabled stamps notify_enabled_overridden_at');
}
console.log('  ✓ T475: updateServiceLimits/updateJobTimeout/updateWorkflowSchedule/Concurrency/NotifyEnabled stamp the matching _overridden_at column');

{
  // ── T475: listStaleOverrides — NULL-timestamped or older-than-threshold ──
  syncService({ name: 't475-stale-svc', description: 'd', ratePerMinute: 10, paid: false });
  updateServiceLimits('t475-stale-svc', { rate_per_minute: 5, daily_cap: null, monthly_cap: null, timeout_ms: null });
  // Force a NULL timestamp directly (simulates an override set before this column existed).
  db.prepare('UPDATE services SET limits_overridden_at = NULL WHERE name = ?').run('t475-stale-svc');

  syncJob({ name: 't475-fresh-job', timeoutMs: 1000, run: async () => {} });
  updateJobTimeout('t475-fresh-job', 2000); // freshly overridden — should NOT be stale under a real threshold

  const staleAll = listStaleOverrides(0); // threshold 0 → everything overridden counts as stale
  assert.ok(
    staleAll.some((s) => s.table === 'services' && s.name === 't475-stale-svc' && s.field === 'limits'),
    'NULL-timestamped override is reported (unknown age, always report)',
  );
  const staleEntry = staleAll.find((s) => s.table === 'services' && s.name === 't475-stale-svc')!;
  assert.equal(staleEntry.ageMs, null, 'NULL-timestamped override has ageMs === null');

  const staleFarFuture = listStaleOverrides(365 * 24 * 60 * 60 * 1000); // 1 year threshold
  assert.ok(
    !staleFarFuture.some((s) => s.table === 'jobs' && s.name === 't475-fresh-job'),
    'a freshly-set override is NOT reported under a 1-year threshold',
  );
  assert.ok(
    staleFarFuture.some((s) => s.table === 'services' && s.name === 't475-stale-svc'),
    'the NULL-timestamped override is still reported regardless of threshold',
  );
}
console.log('  ✓ T475: listStaleOverrides returns NULL-timestamped-or-older-than-threshold overrides across services/workflows/jobs');

{
  // ── T478: serviceCacheCounts / clearServiceCache ──
  db.prepare('DELETE FROM service_cache').run();
  setCachedServiceResponse('t478-svc-a', 'key1', { a: 1 });
  setCachedServiceResponse('t478-svc-a', 'key2', { a: 2 });
  setCachedServiceResponse('t478-svc-b', 'key1', { b: 1 });

  const counts = serviceCacheCounts();
  const a = counts.find((c) => c.service_name === 't478-svc-a');
  const b = counts.find((c) => c.service_name === 't478-svc-b');
  assert.equal(a?.count, 2, 'serviceCacheCounts groups rows per service');
  assert.equal(b?.count, 1, 'serviceCacheCounts groups rows per service');

  const clearedOne = clearServiceCache('t478-svc-a');
  assert.equal(clearedOne, 2, 'clearServiceCache(name) deletes only that service\'s rows and returns the count');
  assert.equal(serviceCacheCounts().find((c) => c.service_name === 't478-svc-a'), undefined, 'cleared service no longer appears');
  assert.ok(serviceCacheCounts().some((c) => c.service_name === 't478-svc-b'), 'other services are untouched');

  const clearedAll = clearServiceCache();
  assert.equal(clearedAll, 1, 'clearServiceCache() with no argument clears every remaining row');
  assert.equal(serviceCacheCounts().length, 0, 'service_cache is empty after clearing all');
}
console.log('  ✓ T478: serviceCacheCounts/clearServiceCache scope correctly and report accurate counts');

{
  // ── T609: listServiceCacheRows ──
  db.prepare('DELETE FROM service_cache').run();

  // Insert test rows directly via the DB with explicit timestamps to control order
  // We control the timestamps directly to ensure DESC ordering is deterministic
  const now = new Date();
  const time1 = new Date(now.getTime() - 2000).toISOString(); // oldest
  const time2 = new Date(now.getTime() - 1000).toISOString(); // middle
  const time3 = new Date(now.getTime()).toISOString();       // newest

  db.prepare('INSERT INTO service_cache (service_name, cache_key, response_json, cached_at) VALUES (?, ?, ?, ?)')
    .run('svc-1', 'key-a', JSON.stringify({ data: 'alpha' }), time1);
  db.prepare('INSERT INTO service_cache (service_name, cache_key, response_json, cached_at) VALUES (?, ?, ?, ?)')
    .run('svc-1', 'key-b', JSON.stringify({ data: 'beta' }), time2);
  db.prepare('INSERT INTO service_cache (service_name, cache_key, response_json, cached_at) VALUES (?, ?, ?, ?)')
    .run('svc-2', 'key-x', JSON.stringify({ data: 'xray' }), time3);

  // Test: listServiceCacheRows() with no args returns all rows ordered by cached_at DESC
  const allRows = listServiceCacheRows();
  assert.equal(allRows.length, 3, 'listServiceCacheRows() returns all rows');
  assert.equal(allRows[0].service_name, 'svc-2', 'first row is most recently cached (DESC order)');
  assert.equal(allRows[0].cache_key, 'key-x', 'first row has correct cache_key');
  assert.equal(allRows[1].service_name, 'svc-1', 'second row is svc-1');
  assert.equal(allRows[1].cache_key, 'key-b', 'second row is key-b (more recent than key-a)');
  assert.equal(allRows[2].service_name, 'svc-1', 'third row is svc-1');
  assert.equal(allRows[2].cache_key, 'key-a', 'third row is key-a (oldest)');

  // Test: response_json is returned as raw string, not parsed
  assert.equal(typeof allRows[0].response_json, 'string', 'response_json is a string');
  assert.ok(allRows[0].response_json.includes('xray'), 'response_json contains the stored data as JSON');

  // Test: listServiceCacheRows(serviceName) returns only that service's rows
  const svc1Rows = listServiceCacheRows('svc-1');
  assert.equal(svc1Rows.length, 2, 'filtered query returns only svc-1 rows');
  assert.equal(svc1Rows[0].cache_key, 'key-b', 'svc-1 most recent is key-b');
  assert.equal(svc1Rows[1].cache_key, 'key-a', 'svc-1 older is key-a');

  const svc2Rows = listServiceCacheRows('svc-2');
  assert.equal(svc2Rows.length, 1, 'filtered query returns only svc-2 rows (single row)');
  assert.equal(svc2Rows[0].cache_key, 'key-x', 'svc-2 single row is key-x');

  // Test: unknown service returns empty array
  const unknownRows = listServiceCacheRows('unknown-service');
  assert.equal(unknownRows.length, 0, 'unknown service returns empty array');
}
console.log('  ✓ T609: listServiceCacheRows lists cache rows ordered by cached_at DESC, filtered by service');

// ---------------------------------------------------------------------------
// Soft-stop vs forward progress: a 'skipped' ledger row is NOT an advance.
// This is the store-level half of the fix for the places incident, where a stage
// that completed zero items looked productive purely because its quota soft-stop
// wrote one 'skipped' row.
// ---------------------------------------------------------------------------
{
  const STALL_JOB = 'stall-job';
  const OTHER_JOB = 'stall-other';
  syncJob({ name: STALL_JOB, run: async () => {} });
  syncJob({ name: OTHER_JOB, run: async () => {} });
  syncWorkflow({ name: 'stall-wf', jobs: [{ job: STALL_JOB }, { job: OTHER_JOB, dependsOn: [STALL_JOB] }] });

  // A run whose ONLY ledger write is a soft stop: it had work and completed none.
  const stallRun = createWorkflowRun('stall-wf', 'schedule');
  markWorkItem(STALL_JOB, 'p1', 'skipped', { rootKey: 'p1', workflowRunId: stallRun });
  assert.equal(
    hasJobAdvancedAnyItem(stallRun, STALL_JOB), false,
    'a lone skipped row is NOT forward progress (this is the bug that hid the Gemini outage)',
  );
  assert.equal(jobSoftStoppedThisRun(stallRun, STALL_JOB), true, 'the soft stop itself IS detected');

  // A run that completed real work and THEN soft-stopped is genuine progress.
  const mixedRun = createWorkflowRun('stall-wf', 'schedule');
  markWorkItem(STALL_JOB, 'p2', 'success', { rootKey: 'p2', workflowRunId: mixedRun });
  markWorkItem(STALL_JOB, 'p3', 'skipped', { rootKey: 'p3', workflowRunId: mixedRun });
  assert.equal(hasJobAdvancedAnyItem(mixedRun, STALL_JOB), true, 'success + skipped is still forward progress');
  assert.equal(jobSoftStoppedThisRun(mixedRun, STALL_JOB), true, 'and the soft stop is still reported');

  // A stage that touched nothing at all soft-stopped nothing either.
  assert.equal(jobSoftStoppedThisRun(mixedRun, OTHER_JOB), false, 'a job that wrote nothing did not soft stop');
  assert.equal(hasJobAdvancedAnyItem(mixedRun, OTHER_JOB), false, 'and it made no progress');

  // A failed item is forward progress: it was genuinely attempted.
  const failRun = createWorkflowRun('stall-wf', 'schedule');
  markWorkItem(STALL_JOB, 'p4', 'failed', { rootKey: 'p4', workflowRunId: failRun });
  assert.equal(hasJobAdvancedAnyItem(failRun, STALL_JOB), true, 'a failed attempt still counts as advancing');
  assert.equal(jobSoftStoppedThisRun(failRun, STALL_JOB), false, 'a failure is not a soft stop');
}
console.log('  ✓ soft-stop skips are not forward progress; jobSoftStoppedThisRun detects them');

// ---------------------------------------------------------------------------
// workflowRunItemTally + workflowStuckCount — the numbers the aggregate push carries.
// ---------------------------------------------------------------------------
{
  const TJOB = 'tally-job';
  syncJob({ name: TJOB, run: async () => {} });
  syncWorkflow({ name: 'tally-wf', jobs: [{ job: TJOB }] });

  const emptyRun = createWorkflowRun('tally-wf', 'schedule');
  assert.deepEqual(
    workflowRunItemTally(emptyRun), { done: 0, failed: 0, skipped: 0 },
    'a run that touched nothing tallies all zeroes',
  );

  const tRun = createWorkflowRun('tally-wf', 'schedule');
  markWorkItem(TJOB, 'a', 'success', { workflowRunId: tRun });
  markWorkItem(TJOB, 'b', 'success', { workflowRunId: tRun });
  markWorkItem(TJOB, 'c', 'failed', { workflowRunId: tRun });
  markWorkItem(TJOB, 'd', 'skipped', { workflowRunId: tRun });
  assert.deepEqual(
    workflowRunItemTally(tRun), { done: 2, failed: 1, skipped: 1 },
    'tally counts done/failed/skipped for the items THIS run touched',
  );

  // Items from another run are not counted.
  assert.deepEqual(workflowRunItemTally(emptyRun), { done: 0, failed: 0, skipped: 0 }, 'tally is per-run');

  // Stuck = failed AND out of retries, across the workflow's member jobs.
  assert.equal(workflowStuckCount('tally-wf'), 0, 'one failed attempt is not yet stuck');
  // A second failure in the SAME run is the same attempt (one is counted per run), so it is still not stuck...
  markWorkItem(TJOB, 'c', 'failed', { attempts: 4, workflowRunId: tRun });
  assert.equal(workflowStuckCount('tally-wf'), 0, 'failing again in the same run does not use up the attempts');
  // ...and a later run that fails it for the last time makes it stuck.
  markWorkItem(TJOB, 'c', 'failed', { attempts: 4, workflowRunId: createWorkflowRun('tally-wf', 'schedule') });
  assert.equal(workflowStuckCount('tally-wf'), 1, 'a failed item at max attempts is stuck');
  assert.equal(workflowStuckCount('no-such-wf'), 0, 'an unknown workflow has no stuck items');
}
console.log('  ✓ workflowRunItemTally + workflowStuckCount report per-run and standing counts');

// ---------------------------------------------------------------------------
// stalledJobsInRun — names the stage that soft-stopped having done nothing, even
// when a bulk sibling stage swamps the run's totals (the places shape).
// ---------------------------------------------------------------------------
{
  const BULK = 'sj-bulk';
  const TERMINAL = 'sj-terminal';
  syncJob({ name: BULK, run: async () => {} });
  syncJob({ name: TERMINAL, run: async () => {} });
  syncWorkflow({ name: 'sj-wf', jobs: [{ job: BULK }, { job: TERMINAL, dependsOn: [BULK] }] });

  const runId = createWorkflowRun('sj-wf', 'schedule');
  // The bulk first stage re-records its whole catalogue, exactly as places-ingest does.
  for (let i = 0; i < 50; i++) markWorkItem(BULK, `b${i}`, 'success', { workflowRunId: runId });
  // The terminal stage soft-stops having completed nothing.
  markWorkItem(TERMINAL, 'blocked', 'skipped', { workflowRunId: runId });

  assert.deepEqual(
    stalledJobsInRun(runId), [TERMINAL],
    'the stalled terminal stage is named even though the run tallies 50 done',
  );
  assert.equal(workflowRunItemTally(runId).done, 50, 'the bulk stage does inflate the done count — hence the naming');

  // A stage that soft-stopped AFTER real work is not stalled.
  const okRun = createWorkflowRun('sj-wf', 'schedule');
  markWorkItem(TERMINAL, 'did-one', 'success', { workflowRunId: okRun });
  markWorkItem(TERMINAL, 'then-stopped', 'skipped', { workflowRunId: okRun });
  assert.deepEqual(stalledJobsInRun(okRun), [], 'progress-then-softstop is not a stall');

  // A run with no soft stops at all reports nothing.
  const cleanRun = createWorkflowRun('sj-wf', 'schedule');
  markWorkItem(BULK, 'b0', 'success', { workflowRunId: cleanRun });
  assert.deepEqual(stalledJobsInRun(cleanRun), [], 'a clean run has no stalled stages');
}
console.log('  ✓ stalledJobsInRun names a stalled stage even when a bulk sibling swamps the totals');
