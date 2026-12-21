// What reaches the owner's phone when a workflow run ends. This is the one place that
// decides it; the rules are described in src/core/CLAUDE.md ("Notifications").
//
//   news (a stage called ctx.announce)   push it, with its content
//   partial or failed                    push what broke; a problem already told about
//                                        is repeated once a week until it is fixed
//   anything else                        no push, and a log line saying so
//
// A run sends at most one push. Everything is saved before it is sent, so a push that
// cannot go out is sent later (`deliverUndelivered`) instead of lost.
import {
  addWorkflowLog,
  badStagesInRun,
  clearWorkflowProblem,
  dropUnsentNotifications,
  failedItemsInRun,
  getWorkflowProblem,
  getWorkflowRun,
  markNotificationsSent,
  pendingNotifications,
  pruneSentNotifications,
  queueNotification,
  runsWithUnsentNotifications,
  saveWorkflowProblem,
  type NotificationRow,
} from '../db/store.js';
import type { JobDefinition, LogLevel, WorkflowDefinition, WorkflowRunStatus } from './types.js';
import { push, workflowNotificationBody } from './notifier.js';

const HOUR_MS = 3_600_000;
/** Six and a half days, so that a nightly run which starts a little early still counts as a week later. */
const REMIND_AFTER_MS = 156 * HOUR_MS;
/** ntfy turns a message over 4,096 bytes into an attachment, which the phone does not show. */
const MAX_BODY_BYTES = 3_800;
/** Failed items named in a push. */
const ITEMS_NAMED = 8;
const RETRY_EVERY_MS = 10 * 60_000;
const KEEP_SENT_DAYS = 90;

export interface SettledRun {
  workflow: WorkflowDefinition;
  workflowRunId: string;
  status: WorkflowRunStatus | 'skipped';
  log: (message: string, level?: LogLevel) => void;
}

/** Decide what a finished run is worth telling, and send it. */
export async function settleRun(run: SettledRun, opts: { getJob: (name: string) => JobDefinition | undefined; now?: number }): Promise<void> {
  const { workflow, workflowRunId, status, log } = run;
  const now = opts.now ?? Date.now();
  if (status === 'partial' || status === 'failed') {
    noteProblem(run, opts.getJob, now);
  } else if (status !== 'cancelled' && getWorkflowRun(workflowRunId)?.run_limit == null && clearWorkflowProblem(workflow.name)) {
    // A limited run only looked at some of the items, so it cannot say the problem is gone.
    log('The problem this workflow had is fixed');
  }
  if (pendingNotifications(workflowRunId).length === 0) {
    log(`No notification sent: the run ended ${status}, with nothing new to tell`);
    return;
  }
  await deliver(workflowRunId, log);
}

interface ProblemPart {
  /** What makes it the same problem as last time. */
  id: string;
  text: string;
}

function noteProblem({ workflow, workflowRunId, status, log }: SettledRun, getJob: (name: string) => JobDefinition | undefined, now: number): void {
  const quiet = (job: string) => getJob(job)?.quietFailure === true;
  const stages = badStagesInRun(workflowRunId);
  const items = failedItemsInRun(workflowRunId).filter((i) => !quiet(i.job_name));
  const parts: ProblemPart[] = stages.filter((s) => !quiet(s.job_name)).map((s) => {
    const why = s.outcome_reason === 'stalled'
      ? 'stopped early without finishing anything, because of a limit or an outage'
      : firstLine(s.error) || s.status;
    return { id: `${s.job_name}|${sameEveryNight(why)}`, text: `${s.job_name}: ${why}` };
  });
  const stageCount = parts.length;
  // Each item is its own part: a second place failing is news even though the stage
  // says "1 place failed" both nights.
  for (const i of items) {
    const why = itemError(i.detail);
    parts.push({ id: `${i.job_name}|item|${i.item_key}`, text: `• ${i.title ?? i.item_key}${why ? `: ${why}` : ''}` });
  }
  if (parts.length === 0 && stages.length > 0) {
    log(`Nothing to push about: ${stages.map((s) => s.job_name).join(', ')} only repeats a problem already reported by another workflow`);
    clearWorkflowProblem(workflow.name);
    return;
  }
  if (parts.length === 0) {
    const why = firstLine(getWorkflowRun(workflowRunId)?.end_reason ?? null) || `the run ended ${status}`;
    parts.push({ id: `run|${sameEveryNight(why)}`, text: why });
  }

  const known = getWorkflowProblem(workflow.name);
  const isNew = parts.some((p) => !known?.parts.includes(p.id));
  if (known && !isNew && now - known.notifiedAtMs < REMIND_AFTER_MS) {
    log(`Already told about this problem on ${day(known.notifiedAtMs)}: it is pushed again weekly until it is fixed`);
    return;
  }

  const named = parts.slice(0, stageCount + ITEMS_NAMED).map((p) => p.text);
  if (parts.length > named.length) named.push(`• and ${parts.length - named.length} more`);
  const lines = [
    ...(known && !isNew ? [`Not fixed since ${day(known.sinceMs)}. The next reminder is in a week.`] : []),
    ...named,
    '',
    workflowNotificationBody(workflow.name, workflowRunId, status),
  ];
  queueNotification({
    workflowRunId,
    workflowName: workflow.name,
    jobName: null,
    kind: 'problem',
    title: `${workflow.name} ${known && !isNew ? 'is still failing' : status === 'failed' ? 'failed' : 'partly failed'}`,
    body: lines.join('\n'),
    priority: 'high',
    tags: 'rotating_light',
  });
  saveWorkflowProblem(workflow.name, {
    parts: [...new Set([...(known?.parts ?? []), ...parts.map((p) => p.id)])],
    sinceMs: known?.sinceMs ?? now,
    notifiedAtMs: now,
  });
}

function firstLine(error: string | null): string {
  return (error ?? '').split('\n')[0].replace(/^(Uncaught )?(\w*Error): /, '').trim().slice(0, 400);
}

/** Numbers differ from night to night ("3 of 20 failed") without it being another problem. */
function sameEveryNight(text: string): string {
  return text.toLowerCase().replace(/\d+/g, '#').slice(0, 200);
}

function itemError(detail: string | null): string {
  try {
    const d = JSON.parse(detail ?? 'null') as Record<string, unknown> | null;
    const e = d?.error ?? d?.reason;
    return typeof e === 'string' ? firstLine(e).slice(0, 160) : '';
  } catch {
    return '';
  }
}

const day = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

// ── sending ──

const RANK = { default: 0, high: 1, urgent: 2 };

/** One push at a time, so that a retry and a run that is just ending never send the same rows twice. */
let queue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

/** Send everything a run has to say as one push. False when it could not be sent. */
function deliver(workflowRunId: string, log: SettledRun['log'], opts: { quietly?: boolean } = {}): Promise<boolean> {
  return oneAtATime(async () => {
    const rows = pendingNotifications(workflowRunId);
    if (rows.length === 0) return true;
    const m = compose(rows);
    const res = await push(m.title, m.body, { job: rows[0].workflow_name, priority: m.priority, tags: m.tags });
    if (res.ok) {
      markNotificationsSent(rows.map((r) => r.id));
      log(`Notification sent: ${m.title}`);
    } else if (!opts.quietly) {
      log(`Notification could not be sent (${res.error}): ${m.title}. It is kept and will be sent later.`, 'error');
    }
    return res.ok;
  });
}

function compose(rows: NotificationRow[]): { title: string; body: string; priority: string; tags: string } {
  const [first, ...rest] = [...rows].sort((a, b) => RANK[b.priority] - RANK[a.priority] || a.id - b.id);
  const share = Math.floor(MAX_BODY_BYTES / rows.length);
  return {
    title: first.title,
    body: [fitText(first.body, share), ...rest.map((r) => fitText(`${r.title}\n${r.body}`, share - 2))].join('\n\n'),
    priority: first.priority,
    tags: first.tags || 'bell',
  };
}

/** Cut a text that is too long at the end of a line, and say how many lines are missing. */
export function fitText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const lines = text.split('\n');
  for (let keep = lines.length - 1; keep > 0; keep--) {
    const cut = `${lines.slice(0, keep).join('\n')}\n…and ${lines.length - keep} more, on the dashboard`;
    if (Buffer.byteLength(cut) <= maxBytes) return cut;
  }
  let cut = lines[0];
  while (Buffer.byteLength(cut) > maxBytes - 3) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return `${cut}…`;
}

/** Send what earlier runs could not. Stops at the first push that fails: the rest would too. */
export async function deliverUndelivered(): Promise<void> {
  for (const { workflowRunId, muted } of runsWithUnsentNotifications()) {
    if (muted) dropUnsentNotifications(workflowRunId);
    else if (!(await deliver(workflowRunId, (m, level) => addWorkflowLog(workflowRunId, m, level), { quietly: true }))) return;
  }
}

let timer: NodeJS.Timeout | null = null;

/** The daemon's retry loop: shortly after startup, then every ten minutes. */
export function startNotificationRetry(): void {
  const tick = () => {
    deliverUndelivered()
      .then(() => pruneSentNotifications(KEEP_SENT_DAYS))
      .catch((e) => console.error('[notifications] retry failed (will try again):', e));
  };
  setTimeout(tick, 15_000).unref();
  timer = setInterval(tick, RETRY_EVERY_MS);
  timer.unref();
}

export function stopNotificationRetry(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
