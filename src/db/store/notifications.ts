import { db } from '../index.js';

// What runs want to tell the owner, and which problems they already know about. The
// rules for what is worth a push are in src/core/run-notifications.ts; this is only
// the storage.

export type NotificationPriority = 'default' | 'high' | 'urgent';

export interface NewNotification {
  workflowRunId: string;
  workflowName: string;
  jobName: string | null;
  kind: 'news' | 'problem';
  title: string;
  body: string;
  priority?: NotificationPriority;
  tags?: string;
}

export interface NotificationRow {
  id: number;
  workflow_run_id: string;
  workflow_name: string;
  job_name: string | null;
  kind: 'news' | 'problem';
  title: string;
  body: string;
  priority: NotificationPriority;
  tags: string;
}

/** Save something to be sent. Whatever `record` writes is saved with it, or neither is. */
export function queueNotification(n: NewNotification, record?: () => void): void {
  db.transaction(() => {
    record?.();
    db.prepare(`
      INSERT INTO notifications (workflow_run_id, workflow_name, job_name, kind, title, body, priority, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(n.workflowRunId, n.workflowName, n.jobName, n.kind, n.title, n.body, n.priority ?? 'default', n.tags ?? '');
  }).immediate();
}

/** What this run still has to send, oldest first. */
export function pendingNotifications(workflowRunId: string): NotificationRow[] {
  return db.prepare('SELECT * FROM notifications WHERE workflow_run_id = ? AND sent_at IS NULL ORDER BY id')
    .all(workflowRunId) as NotificationRow[];
}

/** Runs that have ended with something still unsent, oldest first, and whether their workflow is muted now. */
export function runsWithUnsentNotifications(): { workflowRunId: string; muted: boolean }[] {
  return (db.prepare(`
    SELECT n.workflow_run_id AS id, COALESCE(w.notify_enabled, 1) AS enabled
    FROM notifications n
    LEFT JOIN workflow_runs r ON r.id = n.workflow_run_id
    LEFT JOIN workflows w ON w.name = n.workflow_name
    WHERE n.sent_at IS NULL AND COALESCE(r.status, '') <> 'running'
    GROUP BY n.workflow_run_id ORDER BY MIN(n.id)
  `).all() as { id: string; enabled: number }[]).map((r) => ({ workflowRunId: r.id, muted: r.enabled === 0 }));
}

export function markNotificationsSent(ids: number[]): void {
  const mark = db.prepare("UPDATE notifications SET sent_at = datetime('now') WHERE id = ?");
  db.transaction(() => { for (const id of ids) mark.run(id); }).immediate();
}

/** Throw away what a muted workflow's run wanted to say. Returns how many messages that was. */
export function dropUnsentNotifications(workflowRunId: string): number {
  return db.prepare('DELETE FROM notifications WHERE workflow_run_id = ? AND sent_at IS NULL').run(workflowRunId).changes;
}

/** Forget messages sent more than `keepDays` ago. */
export function pruneSentNotifications(keepDays: number): number {
  return db.prepare("DELETE FROM notifications WHERE sent_at < datetime('now', ?)").run(`-${keepDays} days`).changes;
}

// ── the problem a workflow has right now ──

export interface WorkflowProblem {
  parts: string[];
  sinceMs: number;
  notifiedAtMs: number;
}

export function getWorkflowProblem(workflowName: string): WorkflowProblem | null {
  const row = db.prepare('SELECT parts, since_ms, notified_at_ms FROM workflow_problems WHERE workflow_name = ?')
    .get(workflowName) as { parts: string; since_ms: number; notified_at_ms: number } | undefined;
  return row ? { parts: JSON.parse(row.parts) as string[], sinceMs: row.since_ms, notifiedAtMs: row.notified_at_ms } : null;
}

export function saveWorkflowProblem(workflowName: string, p: WorkflowProblem): void {
  db.prepare(`
    INSERT INTO workflow_problems (workflow_name, parts, since_ms, notified_at_ms) VALUES (?, ?, ?, ?)
    ON CONFLICT(workflow_name) DO UPDATE SET parts = excluded.parts, since_ms = excluded.since_ms, notified_at_ms = excluded.notified_at_ms
  `).run(workflowName, JSON.stringify(p.parts), p.sinceMs, p.notifiedAtMs);
}

/** The workflow is well again. True when it had a problem. */
export function clearWorkflowProblem(workflowName: string): boolean {
  return db.prepare('DELETE FROM workflow_problems WHERE workflow_name = ?').run(workflowName).changes > 0;
}

// ── what went wrong in one run ──

/** The last attempt of every stage of a run that did not end well. */
export function badStagesInRun(workflowRunId: string): { job_name: string; status: string; outcome_reason: string | null; error: string | null }[] {
  return db.prepare(`
    SELECT job_name, status, outcome_reason, error FROM runs
    WHERE rowid IN (SELECT MAX(rowid) FROM runs WHERE workflow_run_id = ? GROUP BY job_name)
      AND (status IN ('failed', 'timeout') OR outcome_reason IN ('stalled', 'overlap'))
    ORDER BY rowid
  `).all(workflowRunId) as { job_name: string; status: string; outcome_reason: string | null; error: string | null }[];
}

/** The items this run touched whose ledger row now says `failed`. */
export function failedItemsInRun(workflowRunId: string): { job_name: string; item_key: string; title: string | null; detail: string | null }[] {
  return db.prepare(`
    SELECT r.job_name, r.item_key, r.title, w.detail
    FROM work_item_runs r
    JOIN work_items w ON w.job_name = r.job_name AND w.item_key = r.item_key
    WHERE r.workflow_run_id = ? AND w.status = 'failed'
    ORDER BY r.rowid
  `).all(workflowRunId) as { job_name: string; item_key: string; title: string | null; detail: string | null }[];
}
