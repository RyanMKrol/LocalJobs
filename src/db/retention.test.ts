// pruneRunHistoryChunk: old runs lose their per-run I/O detail in chunks; recent
// runs, each workflow's newest N runs, running runs, and everything that is not
// I/O detail (the runs themselves, logs, the ledger) are all kept.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { db } from './index.js';
import {
  addLog, addWorkflowLog, createRun, createWorkflowRun, deleteServiceCacheRows, expiredServiceCacheRows, finishWorkflowRun,
  getWorkItem, getWorkflowRun, markWorkItem, pruneOldLogsChunk, pruneRunHistoryChunk, pruneServiceUsageChunk,
  pruneUnchangedItemsChunk, recordRunInput, runsForUnchangedPrune, serviceCallsThisMonth, setCachedServiceResponse,
  syncJob, syncService, syncWorkflow,
} from './store.js';

syncJob({ name: 'ret-job', run: async () => {} });
syncWorkflow({ name: 'ret-wf', jobs: [{ job: 'ret-job' }] });

function run(daysAgo: number, items: number, opts: { running?: boolean } = {}): string {
  const id = createWorkflowRun('ret-wf', 'schedule');
  db.prepare("UPDATE workflow_runs SET started_at = datetime('now', ?) WHERE id = ?").run(`-${daysAgo} days`, id);
  for (let i = 0; i < items; i++) markWorkItem('ret-job', `${id}-item-${i}`, 'success', { workflowRunId: id });
  recordRunInput({ workflowRunId: id, cycle: 1, jobName: 'ret-job', port: 'p', producerJob: 'x', artifactKey: 'p', ok: true });
  if (!opts.running) finishWorkflowRun(id, 'success');
  return id;
}
const linkage = (id: string) => (db.prepare('SELECT COUNT(*) c FROM work_item_runs WHERE workflow_run_id = ?').get(id) as { c: number }).c;
const inputs = (id: string) => (db.prepare('SELECT COUNT(*) c FROM run_inputs WHERE workflow_run_id = ?').get(id) as { c: number }).c;

test('old runs are trimmed chunk by chunk; recent, newest-N and running runs are kept', () => {
  const ancient = run(400, 7);       // old, not in the newest 2 → trimmed
  const old = run(200, 3);           // old, not in the newest 2 → trimmed
  const oldRunning = run(150, 2, { running: true }); // old but RUNNING → kept
  const keptByCount = run(120, 4);   // old, but among the newest 2 → kept
  const recent = run(1, 5);          // recent → kept

  const opts = { keepDays: 90, keepRunsPerWorkflow: 2, chunk: 4 };
  // Oldest first, never more than `chunk` rows per call.
  assert.deepEqual(pruneRunHistoryChunk(opts), { deleted: 4, done: false });
  assert.equal(linkage(ancient), 3);
  assert.equal(inputs(ancient), 1, 'small per-run records go once the big table is drained for that run');
  assert.deepEqual(pruneRunHistoryChunk(opts), { deleted: 4, done: false }); // 3 linkage + 1 run_inputs
  assert.equal(linkage(ancient), 0);
  assert.equal(inputs(ancient), 0);
  assert.deepEqual(pruneRunHistoryChunk(opts), { deleted: 4, done: false }); // `old`: 3 linkage + 1 run_inputs
  assert.deepEqual(pruneRunHistoryChunk(opts), { deleted: 0, done: true });

  assert.equal(linkage(old), 0);
  assert.equal(linkage(oldRunning), 2, 'a running run is never trimmed');
  assert.equal(linkage(keptByCount), 4, "a workflow's newest N runs are kept however old");
  assert.equal(linkage(recent), 5);
  assert.equal(inputs(recent), 1);

  // Only I/O detail went: the run row and the ledger are intact.
  assert.equal(getWorkflowRun(ancient)?.status, 'success');
  assert.equal(getWorkItem('ret-job', `${ancient}-item-0`)?.status, 'success');
  finishWorkflowRun(oldRunning, 'cancelled');
});

// pruneOldLogsChunk: log lines older than the cutoff go, chunk by chunk, except
// those of each workflow's newest N runs. The runs themselves stay.
syncJob({ name: 'logret-job', run: async () => {} });
syncWorkflow({ name: 'logret-wf', jobs: [{ job: 'logret-job' }] });

function loggedRun(daysAgo: number, lines: number): { wf: string; member: string } {
  const wf = createWorkflowRun('logret-wf', 'schedule');
  const member = createRun('logret-job', 'schedule', 1, wf);
  for (let i = 0; i < lines; i++) addLog(member, `line ${i}`);
  addWorkflowLog(wf, 'started');
  const at = `-${daysAgo} days`;
  db.prepare("UPDATE workflow_runs SET started_at = datetime('now', ?) WHERE id = ?").run(at, wf);
  db.prepare("UPDATE run_logs SET ts = datetime('now', ?) WHERE run_id = ?").run(at, member);
  db.prepare("UPDATE workflow_run_logs SET ts = datetime('now', ?) WHERE workflow_run_id = ?").run(at, wf);
  finishWorkflowRun(wf, 'success');
  return { wf, member };
}
const stageLines = (id: string) => (db.prepare('SELECT COUNT(*) c FROM run_logs WHERE run_id = ?').get(id) as { c: number }).c;
const frameworkLines = (id: string) => (db.prepare('SELECT COUNT(*) c FROM workflow_run_logs WHERE workflow_run_id = ?').get(id) as { c: number }).c;

test('old log lines are trimmed chunk by chunk; recent lines and the newest-N runs keep theirs', () => {
  const ancient = loggedRun(300, 5);     // old, not among the newest 2 → trimmed
  const old = loggedRun(100, 2);         // old, not among the newest 2 → trimmed
  const keptByCount = loggedRun(60, 3);  // old, but among the newest 2 → kept
  const recent = loggedRun(2, 4);        // recent → kept

  const opts = { keepDays: 42, keepRunsPerWorkflow: 2, chunk: 4 };
  assert.deepEqual(pruneOldLogsChunk(opts), { deleted: 4, done: false }, 'oldest first, one chunk at a time');
  assert.equal(stageLines(ancient.member), 1);
  // 1 left of `ancient` + 2 of `old` is under a chunk, so the framework log goes in the same call.
  assert.deepEqual(pruneOldLogsChunk(opts), { deleted: 5, done: true });
  assert.deepEqual(pruneOldLogsChunk(opts), { deleted: 0, done: true }, 'a second sweep finds nothing');

  assert.equal(stageLines(ancient.member), 0);
  assert.equal(frameworkLines(ancient.wf), 0);
  assert.equal(stageLines(old.member), 0);
  assert.equal(frameworkLines(old.wf), 0);
  assert.equal(stageLines(keptByCount.member), 3, "a workflow's newest N runs keep their logs however old");
  assert.equal(frameworkLines(keptByCount.wf), 1);
  assert.equal(stageLines(recent.member), 4);
  assert.equal(frameworkLines(recent.wf), 1);

  // Only log lines went: the run is still there and still says how it ended.
  assert.equal(getWorkflowRun(ancient.wf)?.status, 'success');
});

// Unchanged item rows: only "looked at again, came out the same" goes, from old runs.
syncJob({ name: 'unch-job', run: async () => {} });
syncWorkflow({ name: 'unch-wf', jobs: [{ job: 'unch-job' }] });

function unchangedRun(daysAgo: number, opts: { running?: boolean } = {}): string {
  const id = createWorkflowRun('unch-wf', 'schedule');
  db.prepare("UPDATE workflow_runs SET started_at = datetime('now', ?) WHERE id = ?").run(`-${daysAgo} days`, id);
  for (const key of ['a', 'b', 'c']) markWorkItem('unch-job', key, 'success', { workflowRunId: id, detail: { same: true } });
  markWorkItem('unch-job', 'made', 'success', { workflowRunId: id, from: { job: 'up', key: 'x' }, detail: { same: true } });
  markWorkItem('unch-job', 'news', 'success', { workflowRunId: id, detail: { run: id } });
  if (!opts.running) finishWorkflowRun(id, 'success');
  return id;
}
const keysOf = (id: string) => (db.prepare('SELECT item_key k FROM work_item_runs WHERE workflow_run_id = ? ORDER BY item_key')
  .all(id) as { k: string }[]).map((r) => r.k);

test('unchanged item rows go from old runs; changed, linked, recent, newest-N and running rows stay', () => {
  const first = unchangedRun(60);      // everything is new here, so nothing is "unchanged"
  const old = unchangedRun(50);
  const legacy = unchangedRun(40);
  db.prepare('UPDATE work_item_runs SET changed = NULL WHERE workflow_run_id = ?').run(legacy);
  const oldRunning = unchangedRun(30, { running: true });
  const keptByCount = unchangedRun(20);
  const recent = unchangedRun(1);

  const eligible = runsForUnchangedPrune({ keepDays: 7, keepRunsPerWorkflow: 2 }).filter((id) => [first, old, legacy, oldRunning, keptByCount, recent].includes(id));
  assert.deepEqual(eligible, [first, old, legacy], 'oldest first; never a running, recent or newest-N run');

  assert.deepEqual(pruneUnchangedItemsChunk(first, 2), { deleted: 0, done: true });
  assert.deepEqual(pruneUnchangedItemsChunk(old, 2), { deleted: 2, done: false });
  assert.deepEqual(pruneUnchangedItemsChunk(old, 2), { deleted: 1, done: true });
  assert.deepEqual(pruneUnchangedItemsChunk(legacy, 2), { deleted: 0, done: true }, 'rows from before `changed` existed are left alone');

  assert.deepEqual(keysOf(first), ['a', 'b', 'c', 'made', 'news']);
  assert.deepEqual(keysOf(old), ['made', 'news']);
  assert.equal(getWorkItem('unch-job', 'a')?.status, 'success', 'the ledger is untouched');
  finishWorkflowRun(oldRunning, 'cancelled');
});

test('old service call records go in chunks, never any the monthly cap still needs', () => {
  syncService({ name: 'ret-svc' });
  const add = (daysAgo: number, n: number) => {
    for (let i = 0; i < n; i++) db.prepare("INSERT INTO service_usage (service, ts) VALUES ('ret-svc', datetime('now', ?))").run(`-${daysAgo} days`);
  };
  add(100, 3); add(40, 2); add(31, 1); add(0, 2);
  const left = () => (db.prepare("SELECT COUNT(*) c FROM service_usage WHERE service = 'ret-svc'").get() as { c: number }).c;
  const month = serviceCallsThisMonth('ret-svc');

  assert.deepEqual(pruneServiceUsageChunk({ keepDays: 62, chunk: 2 }), { deleted: 2, done: false });
  assert.deepEqual(pruneServiceUsageChunk({ keepDays: 62, chunk: 2 }), { deleted: 1, done: true });
  assert.equal(left(), 5);
  pruneServiceUsageChunk({ keepDays: 1 });
  assert.equal(left(), 3, 'a shorter setting is raised to 32 days');
  assert.equal(serviceCallsThisMonth('ret-svc'), month);
});

test("expired responses of free services go; a paid service's, recent and just-refreshed ones stay", () => {
  syncService({ name: 'ret-free' });
  syncService({ name: 'ret-paid', paid: true });
  const put = (service: string, key: string, daysAgo: number) => {
    setCachedServiceResponse(service, key, { key });
    db.prepare('UPDATE service_cache SET cached_at = ? WHERE service_name = ? AND cache_key = ?')
      .run(new Date(Date.now() - daysAgo * 86_400_000).toISOString(), service, key);
  };
  put('ret-free', 'old', 10); put('ret-free', 'refreshed', 10); put('ret-free', 'recent', 0.5); put('ret-paid', 'old', 300);
  const cutoff = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const rows = expiredServiceCacheRows(cutoff);
  assert.equal(rows.length, 2);
  put('ret-free', 'refreshed', 0); // written again between the listing and the delete
  assert.equal(deleteServiceCacheRows(rows, cutoff), 1);
  const left = (db.prepare("SELECT service_name || ':' || cache_key k FROM service_cache WHERE service_name LIKE 'ret-%' ORDER BY k").all() as { k: string }[]).map((r) => r.k);
  assert.deepEqual(left, ['ret-free:recent', 'ret-free:refreshed', 'ret-paid:old']);
});
