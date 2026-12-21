// What reaches the phone when a workflow run ends. The rows a run leaves behind are
// written straight to the scratch database; the push itself is a captured fetch.
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { db } from '../db/index.js';
import {
  createRun, createWorkflowRun, finishRun, finishWorkflowRun, getWorkflowLogs, isWorkItemDone, markWorkItem,
  pendingNotifications, queueNotification, setRunNoop, syncJob, syncWorkflow, type FinalWorkflowRunStatus,
} from '../db/store.js';
import type { JobDefinition, WorkflowDefinition } from '../engine/types.js';
import { _resetFetchForTest, _resetNtfyBackoff, _setFetchForTest } from './notifier.js';
import { deliverUndelivered, fitText, settleRun } from './run-notifications.js';

let failures = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e) { failures++; console.error(`✗ ${name}\n`, e); }
}

config.ntfyTopic = 'test-topic-not-real';
const sent: { title: string; body: string; priority: string }[] = [];
let ntfyUp = true;
_setFetchForTest((async (_url: string, init: { body: string; headers: Record<string, string> }) => {
  if (!ntfyUp) return new Response('', { status: 500 });
  sent.push({ title: init.headers.Title, body: init.body, priority: init.headers.Priority });
  return new Response('', { status: 200 });
}) as unknown as typeof fetch);

const DAY = 86_400_000;
let n = 0;
/** A workflow of one or two stages, with a helper that plays one run of it. */
function workflow(quiet = false) {
  const id = ++n;
  const job: JobDefinition = { name: `rn-job-${id}`, quietFailure: quiet, run: async () => {} };
  const other: JobDefinition = { name: `rn-other-${id}`, run: async () => {} };
  const def: WorkflowDefinition = { name: `rn-wf-${id}`, description: '', schedule: null, jobs: [{ job: job.name }, { job: other.name }] };
  syncJob(job); syncJob(other); syncWorkflow(def);
  const jobs = [job, other];
  return {
    def, job,
    async run(status: FinalWorkflowRunStatus, o: { at?: number; error?: string; otherError?: string; stalled?: boolean; limit?: number; during?: (runId: string) => void } = {}) {
      const id = createWorkflowRun(def.name, 'manual', o.limit ?? null);
      for (const [j, error] of [[job, o.error], [other, o.otherError]] as const) {
        const r = createRun(j.name, 'workflow', 1, id);
        finishRun(r, error ? 'failed' : 'success', { error: error ?? null });
        if (o.stalled && j === job) setRunNoop(r, 'stalled');
      }
      o.during?.(id);
      finishWorkflowRun(id, status);
      const before = sent.length;
      const lines: string[] = [];
      await settleRun({ workflow: def, workflowRunId: id, status, log: (m) => lines.push(m) }, { now: o.at ?? 0, getJob: (name) => jobs.find((x) => x.name === name) });
      return { id, sent: sent.slice(before), log: lines.join('\n') };
    },
  };
}
const news = (def: WorkflowDefinition, title: string, body: string, priority?: 'default' | 'high' | 'urgent') => (workflowRunId: string) =>
  queueNotification({ workflowRunId, workflowName: def.name, jobName: 'x', kind: 'news', title, body, priority });

await test('a run that worked and has nothing to tell sends nothing, and says so in its log', async () => {
  const w = workflow();
  for (const status of ['success', 'skipped', 'cancelled'] as const) {
    const r = await w.run(status);
    assert.deepEqual(r.sent, [], status);
    assert.match(r.log, /No notification sent/);
  }
});

await test('a run with news sends the news itself, not "workflow completed"', async () => {
  const w = workflow();
  const r = await w.run('success', { during: news(w.def, '2 film recommendations', 'Heat (1995)\nRonin (1998)') });
  assert.deepEqual(r.sent, [{ title: '2 film recommendations', body: 'Heat (1995)\nRonin (1998)', priority: 'default' }]);
  assert.equal(pendingNotifications(r.id).length, 0);
});

await test('a failed or partial run names the stage that broke and why', async () => {
  const w = workflow();
  const r = await w.run('partial', { error: 'Error: Gemini credits are depleted. Top them up in AI Studio.\n    at foo (bar.ts:1)' });
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].priority, 'high');
  assert.match(r.sent[0].title, new RegExp(w.def.name));
  assert.match(r.sent[0].body, new RegExp(`${w.job.name}: Gemini credits are depleted. Top them up in AI Studio.`));
  assert.doesNotMatch(r.sent[0].body, /bar\.ts/, 'no stack trace');
  assert.equal((await workflow().run('failed', { error: 'boom' })).sent.length, 1);
});

await test('a stage that stopped early having finished nothing is reported', async () => {
  const w = workflow();
  const r = await w.run('partial', { stalled: true });
  assert.match(r.sent[0].body, new RegExp(`${w.job.name}: stopped early`));
});

await test('news and a problem in one run make one push that carries both', async () => {
  const w = workflow();
  const r = await w.run('partial', { error: 'boom', during: news(w.def, 'New films', 'Heat (1995)') });
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].priority, 'high');
  assert.match(r.sent[0].body, /boom/);
  assert.match(r.sent[0].body, /New films\nHeat \(1995\)/);
});

await test('the same problem every night: told at once, then weekly, and again at once after a fix', async () => {
  const w = workflow();
  const nights: number[] = [];
  for (let d = 0; d < 15; d++) {
    // A few minutes early each night: "weekly" must not slip to the eighth day.
    const r = await w.run('partial', { at: d * DAY - d * 60_000, error: `${d + 1}/20 place(s) failed` });
    if (r.sent.length) nights.push(d); else assert.match(r.log, /already told/i);
  }
  assert.deepEqual(nights, [0, 7, 14]);
  await w.run('success', { at: 15 * DAY });
  assert.equal((await w.run('partial', { at: 16 * DAY, error: '1/20 place(s) failed' })).sent.length, 1);
});

await test('a different problem in the same workflow is told at once', async () => {
  const w = workflow();
  assert.equal((await w.run('partial', { at: 0, error: 'timed out' })).sent.length, 1);
  assert.equal((await w.run('partial', { at: DAY, error: 'the API key was revoked' })).sent.length, 1);
  assert.equal((await w.run('partial', { at: 2 * DAY, error: 'timed out', otherError: 'disk full' })).sent.length, 1);
  assert.equal((await w.run('partial', { at: 3 * DAY, error: 'timed out' })).sent.length, 0);
});

await test('a new item failing is a new problem even when the stage error reads the same', async () => {
  const w = workflow();
  const fail = (key: string) => (runId: string) => {
    process.env.LOCALJOBS_WORKFLOW_RUN_ID = runId;
    markWorkItem(w.job.name, key, 'failed', { detail: { name: `Cafe ${key}`, error: 'NOT_FOUND' } });
    delete process.env.LOCALJOBS_WORKFLOW_RUN_ID;
  };
  const first = await w.run('partial', { at: 0, error: '1/1 place(s) failed', during: fail('A') });
  assert.match(first.sent[0].body, /Cafe A: NOT_FOUND/);
  assert.equal((await w.run('partial', { at: DAY, error: '1/1 place(s) failed', during: fail('A') })).sent.length, 0);
  assert.equal((await w.run('partial', { at: 2 * DAY, error: '1/1 place(s) failed', during: fail('B') })).sent.length, 1);
});

await test('a limited run that worked does not count as the fix', async () => {
  const w = workflow();
  await w.run('partial', { at: 0, error: 'boom' });
  await w.run('success', { at: DAY, limit: 1 });
  assert.equal((await w.run('partial', { at: 2 * DAY, error: 'boom' })).sent.length, 0);
});

await test('a stage marked quietFailure does not push, but any other failure in the run does', async () => {
  const w = workflow(true);
  const quiet = await w.run('partial', { error: 'places is failing' });
  assert.deepEqual(quiet.sent, []);
  assert.match(quiet.log, /reported by/);
  const loud = await w.run('partial', { error: 'places is failing', otherError: 'could not write the vault' });
  assert.equal(loud.sent.length, 1);
  assert.match(loud.sent[0].body, /could not write the vault/);
});

await test('a push that could not be sent is kept, and sent later exactly once', async () => {
  const w = workflow();
  ntfyUp = false;
  const r = await w.run('success', { during: news(w.def, 'Kept', 'still here') });
  assert.equal(r.sent.length, 0);
  assert.match(r.log, /will be sent later/);
  await deliverUndelivered();
  assert.equal(pendingNotifications(r.id).length, 1);
  ntfyUp = true;
  const before = sent.length;
  await Promise.all([deliverUndelivered(), deliverUndelivered()]);
  assert.deepEqual(sent.slice(before).map((s) => s.title), ['Kept']);
  assert.ok(getWorkflowLogs(r.id).some((l) => /sent/.test(l.message)));
});

await test('news from a run still going is left for that run to send', async () => {
  const w = workflow();
  const id = createWorkflowRun(w.def.name, 'manual', null);
  news(w.def, 'Early', 'x')(id);
  await deliverUndelivered();
  assert.equal(pendingNotifications(id).length, 1);
  finishWorkflowRun(id, 'cancelled');
  await deliverUndelivered();
  assert.equal(pendingNotifications(id).length, 0);
});

await test('news and the ledger rows that record it are saved together or not at all', () => {
  const w = workflow();
  const id = createWorkflowRun(w.def.name, 'manual', null);
  const row = { workflowRunId: id, workflowName: w.def.name, jobName: w.job.name, kind: 'news' as const, title: 'T', body: 'B' };
  assert.throws(() => queueNotification(row, () => { markWorkItem(w.job.name, 'k', 'success'); throw new Error('crash'); }), /crash/);
  assert.equal(isWorkItemDone(w.job.name, 'k', 1), false);
  assert.equal(pendingNotifications(id).length, 0);
  queueNotification(row, () => markWorkItem(w.job.name, 'k', 'success'));
  assert.equal(isWorkItemDone(w.job.name, 'k', 1), true);
  assert.equal(pendingNotifications(id).length, 1);
  db.prepare('DELETE FROM notifications WHERE workflow_run_id = ?').run(id);
});

await test('a long message is cut at a line and says how much is missing', () => {
  const text = Array.from({ length: 200 }, (_, i) => `• Film number ${i} é`).join('\n');
  const cut = fitText(text, 1000);
  assert.ok(Buffer.byteLength(cut) <= 1000);
  const kept = cut.split('\n').length - 1;
  assert.match(cut, new RegExp(`${200 - kept} more`));
  assert.equal(fitText('short', 1000), 'short');
  assert.ok(Buffer.byteLength(fitText('é'.repeat(5000), 1000)) <= 1000);
});

_resetFetchForTest();
_resetNtfyBackoff();
if (failures) { console.error(`${failures} failed`); process.exit(1); }
