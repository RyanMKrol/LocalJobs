import { db } from '../index.js';
import { listJobs } from './jobs.js';
import { getWorkflowJobs, listWorkflows } from './workflows.js';
import { listServices } from './services.js';

// ═══════════════════════ stale override audit (T475) ═══════════════════════

/**
 * A single `_overridden` flag found set across services/workflows/jobs, for the
 * `overrides-audit` workflow's report. `ageMs` is `null` when the override's
 * `_overridden_at` is NULL — either the flag was set before that column existed
 * (unknown age), or (in principle) some future path re-sets `_overridden` without
 * stamping the timestamp; either way, treat it as "unknown age, always report".
 */
export interface StaleOverride {
  table: 'services' | 'workflows' | 'jobs';
  name: string;
  field: string;
  currentValue: unknown;
  overriddenAt: string | null;
  ageMs: number | null;
}

/**
 * Every currently-set `_overridden` flag across services/workflows/jobs whose
 * override is either unknown-age (`_overridden_at IS NULL`) or has been live for
 * at least `minAgeMs`. Used by the `overrides-audit` workflow to nudge a stable
 * override into becoming the manifest's code default (see the root CLAUDE.md
 * Conventions section: an override is provisional, not a place to retire a value).
 */
export function listStaleOverrides(minAgeMs: number): StaleOverride[] {
  const now = Date.now();
  const isStale = (overriddenAt: string | null): boolean => {
    if (!overriddenAt) return true;
    // SQLite datetimes are UTC strings without a trailing 'Z' (see root CLAUDE.md
    // Gotchas) — append it so Date parses them as UTC, not local time.
    const ts = Date.parse(overriddenAt.endsWith('Z') ? overriddenAt : `${overriddenAt}Z`);
    if (Number.isNaN(ts)) return true;
    return now - ts >= minAgeMs;
  };
  const ageOf = (overriddenAt: string | null): number | null => {
    if (!overriddenAt) return null;
    const ts = Date.parse(overriddenAt.endsWith('Z') ? overriddenAt : `${overriddenAt}Z`);
    return Number.isNaN(ts) ? null : now - ts;
  };

  const out: StaleOverride[] = [];

  for (const s of listServices()) {
    if (s.limits_overridden !== 1 || !isStale(s.limits_overridden_at)) continue;
    out.push({
      table: 'services',
      name: s.name,
      field: 'limits',
      currentValue: {
        rate_per_minute: s.rate_per_minute,
        daily_cap: s.daily_cap,
        monthly_cap: s.monthly_cap,
        timeout_ms: s.timeout_ms,
      },
      overriddenAt: s.limits_overridden_at,
      ageMs: ageOf(s.limits_overridden_at),
    });
  }

  for (const w of listWorkflows()) {
    if (w.schedule_overridden === 1 && isStale(w.schedule_overridden_at)) {
      out.push({
        table: 'workflows',
        name: w.name,
        field: 'schedule',
        currentValue: w.schedule,
        overriddenAt: w.schedule_overridden_at,
        ageMs: ageOf(w.schedule_overridden_at),
      });
    }
    if (w.max_concurrency_overridden === 1 && isStale(w.max_concurrency_overridden_at)) {
      out.push({
        table: 'workflows',
        name: w.name,
        field: 'max_concurrency',
        currentValue: w.max_concurrency,
        overriddenAt: w.max_concurrency_overridden_at,
        ageMs: ageOf(w.max_concurrency_overridden_at),
      });
    }
    if (w.notify_enabled_overridden === 1 && isStale(w.notify_enabled_overridden_at)) {
      out.push({
        table: 'workflows',
        name: w.name,
        field: 'notify_enabled',
        currentValue: w.notify_enabled,
        overriddenAt: w.notify_enabled_overridden_at,
        ageMs: ageOf(w.notify_enabled_overridden_at),
      });
    }
  }

  for (const j of listJobs()) {
    if (j.timeout_ms_overridden !== 1 || !isStale(j.timeout_ms_overridden_at)) continue;
    out.push({
      table: 'jobs',
      name: j.name,
      field: 'timeout_ms',
      currentValue: j.timeout_ms,
      overriddenAt: j.timeout_ms_overridden_at,
      ageMs: ageOf(j.timeout_ms_overridden_at),
    });
  }

  return out;
}

/**
 * One-time recovery helper: delete `success` rows for a job whose `detail` JSON has
 * `[field] == null` — for clearing rows a bug incorrectly recorded as succeeded (a
 * lookup stage that recorded a null result as 'success').
 * Returns the item_keys removed so the caller can report exactly what was reset.
 */
export function deleteNullDetailSuccessItems(jobName: string, field: string): string[] {
  const rows = db.prepare(
    "SELECT item_key, detail FROM work_items WHERE job_name = ? AND status = 'success'",
  ).all(jobName) as { item_key: string; detail: string | null }[];

  const toRemove: string[] = [];
  for (const row of rows) {
    if (!row.detail) continue;
    try {
      const parsed = JSON.parse(row.detail) as Record<string, unknown>;
      if (parsed[field] === null) toRemove.push(row.item_key);
    } catch { /* ignore malformed detail */ }
  }

  if (toRemove.length === 0) return [];

  const del = db.prepare("DELETE FROM work_items WHERE job_name = ? AND item_key = ? AND status = 'success'");
  const tx = db.transaction((keys: string[]) => { for (const key of keys) del.run(jobName, key); });
  tx(toRemove);

  return toRemove;
}

/** How many rows a ledger holds (and how many per-run records point at it). */
export function ledgerSize(jobName: string): { workItems: number; workItemRuns: number } {
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE job_name = ?`).get(jobName) as { n: number }).n;
  return { workItems: count('work_items'), workItemRuns: count('work_item_runs') };
}

/**
 * Delete one job's whole ledger: its `work_items` rows and the per-run records of
 * them. For a ledger that existed only to be displayed and whose stage now
 * declares its output instead (see scripts/cleanup-legacy-display-rows.ts). Never
 * called by a run. Runs, logs and every other job's ledger are untouched.
 */
export function deleteLedgerOfJob(jobName: string): { workItems: number; workItemRuns: number } {
  return db.transaction(() => {
    const workItemRuns = db.prepare('DELETE FROM work_item_runs WHERE job_name = ?').run(jobName).changes;
    const workItems = db.prepare('DELETE FROM work_items WHERE job_name = ?').run(jobName).changes;
    return { workItems, workItemRuns };
  }).immediate();
}

// ════════════════════ workflow output reset (T203) ════════════════════

export interface WorkflowResetResult {
  jobNames: string[];
  itemsDeleted: number;
  runsDeleted: number;
  wfRunsDeleted: number;
}

/** One `work_items` row exactly as stored: what a reset archives and a restore puts back. */
export interface ArchivedLedgerRow {
  job_name: string;
  item_key: string;
  status: string;
  attempts: number;
  detail: string | null;
  created_at: string;
  updated_at: string;
  root_key: string | null;
  parent_key: string | null;
}

/**
 * Every ledger row of a workflow's member jobs, as stored. Read by the reset
 * endpoint BEFORE it clears them, so the rows can be written into the archive.
 */
export function workflowLedgerRows(workflowName: string): ArchivedLedgerRow[] {
  const jobNames = getWorkflowJobs(workflowName).map((m) => m.job_name);
  if (jobNames.length === 0) return [];
  const ph = jobNames.map(() => '?').join(',');
  return db.prepare(
    `SELECT job_name, item_key, status, attempts, detail, created_at, updated_at, root_key, parent_key
       FROM work_items WHERE job_name IN (${ph}) ORDER BY job_name, item_key`,
  ).all(...jobNames) as ArchivedLedgerRow[];
}

/**
 * Put archived ledger rows back. A row whose (job, key) is already in the ledger
 * is left exactly as it is: a restore never overwrites what a later run recorded.
 * Returns how many rows were inserted. MANUAL ONLY (scripts/restore-workflow-archive.ts).
 */
export function restoreLedgerRows(rows: ArchivedLedgerRow[], chunk = 500): number {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO work_items (job_name, item_key, status, attempts, detail, created_at, updated_at, root_key, parent_key)
     VALUES (@job_name, @item_key, @status, @attempts, @detail, @created_at, @updated_at, @root_key, @parent_key)`,
  );
  let inserted = 0;
  const write = db.transaction((batch: ArchivedLedgerRow[]) => {
    for (const r of batch) inserted += insert.run(r).changes;
  });
  for (let i = 0; i < rows.length; i += chunk) write.immediate(rows.slice(i, i + chunk));
  return inserted;
}

/**
 * Clear ALL output data for a workflow — scoped to its member jobs.
 * Deletes in a single transaction:
 *   • `work_item_runs` attribution rows for the member jobs
 *   • `work_items` ledger rows for the member jobs
 *   • `run_logs` for those jobs' runs
 *   • `runs` for those jobs
 *   • `workflow_run_logs` for those workflow runs
 *   • `workflow_runs` for the named workflow
 *
 * Does NOT touch: `data/raw/**` files, definition tables (jobs/workflows/services),
 * user settings (enabled/schedule/concurrency overrides, service limits), or
 * `service_usage` (a cross-workflow spend meter).
 *
 * The API layer archives the ledger rows and the contents of data/out BEFORE calling this
 * (see `archiveWorkflowOutput` in src/api/server.ts), so what this deletes can be put back.
 * MANUAL ONLY — never invoked from the run/schedule path.
 */
export function resetWorkflowOutput(workflowName: string): WorkflowResetResult {
  const members = getWorkflowJobs(workflowName);
  const jobNames = members.map((m) => m.job_name);
  if (jobNames.length === 0) {
    return { jobNames: [], itemsDeleted: 0, runsDeleted: 0, wfRunsDeleted: 0 };
  }
  const ph = jobNames.map(() => '?').join(',');

  const tx = db.transaction(() => {
    // work_item_runs: attribution rows for member jobs
    db.prepare(`DELETE FROM work_item_runs WHERE job_name IN (${ph})`).run(...jobNames);
    // …and any written under another ledger name during this workflow's runs
    db.prepare('DELETE FROM work_item_runs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    // run_artifacts / run_inputs: the per-run record of what each stage read and wrote
    db.prepare('DELETE FROM run_artifacts WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    db.prepare('DELETE FROM run_inputs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    db.prepare('DELETE FROM notifications WHERE workflow_name = ?').run(workflowName);
    db.prepare('DELETE FROM workflow_problems WHERE workflow_name = ?').run(workflowName);
    // work_items: ledger rows for member jobs
    const itemsDeleted = db.prepare(`DELETE FROM work_items WHERE job_name IN (${ph})`).run(...jobNames).changes;
    // run_logs: cascade-delete before runs (subquery avoids large IN lists)
    db.prepare(`DELETE FROM run_logs WHERE run_id IN (SELECT id FROM runs WHERE job_name IN (${ph}))`).run(...jobNames);
    // runs: member job runs
    const runsDeleted = db.prepare(`DELETE FROM runs WHERE job_name IN (${ph})`).run(...jobNames).changes;
    // workflow_run_logs: cascade-delete before workflow_runs
    db.prepare('DELETE FROM workflow_run_logs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    // workflow_runs: all runs of this workflow
    const wfRunsDeleted = db.prepare('DELETE FROM workflow_runs WHERE workflow_name = ?').run(workflowName).changes;
    return { itemsDeleted, runsDeleted, wfRunsDeleted };
  });

  const result = tx();
  return { jobNames, ...result };
}

// ─────────────────── One-off admin: full delete of a stale definition ───────────────────
// Unlike resetWorkflowOutput (which clears OUTPUT but keeps the definition rows),
// these remove the DEFINITION itself + everything under it — for permanently
// retiring a workflow/job/service whose code no longer exists. MANUAL ONLY,
// intended for one-off cleanup scripts (see scripts/cleanup-listens-spotify.ts).

export interface WorkflowDeleteResult {
  workflows: number;
  workflowJobs: number;
  workflowRuns: number;
  workflowRunLogs: number;
}

/** Delete a workflow definition and everything under it. Idempotent (no-op if absent). */
export function deleteWorkflowCompletely(workflowName: string): WorkflowDeleteResult {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM run_artifacts WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    db.prepare('DELETE FROM run_inputs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)').run(workflowName);
    db.prepare('DELETE FROM notifications WHERE workflow_name = ?').run(workflowName);
    db.prepare('DELETE FROM workflow_problems WHERE workflow_name = ?').run(workflowName);
    const workflowRunLogs = db.prepare(
      'DELETE FROM workflow_run_logs WHERE workflow_run_id IN (SELECT id FROM workflow_runs WHERE workflow_name = ?)'
    ).run(workflowName).changes;
    const workflowRuns = db.prepare('DELETE FROM workflow_runs WHERE workflow_name = ?').run(workflowName).changes;
    const workflowJobs = db.prepare('DELETE FROM workflow_jobs WHERE workflow_name = ?').run(workflowName).changes;
    const workflows = db.prepare('DELETE FROM workflows WHERE name = ?').run(workflowName).changes;
    return { workflows, workflowJobs, workflowRuns, workflowRunLogs };
  });
  return tx();
}

export interface JobDeleteResult {
  jobs: number;
  runs: number;
  runLogs: number;
  workItems: number;
  workItemRuns: number;
}

/** Delete a job definition and everything under it. Idempotent (no-op if absent). */
export function deleteJobCompletely(jobName: string): JobDeleteResult {
  const tx = db.transaction(() => {
    const runLogs = db.prepare(
      'DELETE FROM run_logs WHERE run_id IN (SELECT id FROM runs WHERE job_name = ?)'
    ).run(jobName).changes;
    const runs = db.prepare('DELETE FROM runs WHERE job_name = ?').run(jobName).changes;
    const workItemRuns = db.prepare('DELETE FROM work_item_runs WHERE job_name = ?').run(jobName).changes;
    const workItems = db.prepare('DELETE FROM work_items WHERE job_name = ?').run(jobName).changes;
    const jobs = db.prepare('DELETE FROM jobs WHERE name = ?').run(jobName).changes;
    return { jobs, runs, runLogs, workItems, workItemRuns };
  });
  return tx();
}

export interface ServiceDeleteResult {
  services: number;
  serviceConsumers: number;
  serviceUsage: number;
}

/** Delete a service definition and everything under it. Idempotent (no-op if absent). */
export function deleteServiceCompletely(serviceName: string): ServiceDeleteResult {
  const tx = db.transaction(() => {
    const serviceUsage = db.prepare('DELETE FROM service_usage WHERE service = ?').run(serviceName).changes;
    const serviceConsumers = db.prepare('DELETE FROM service_consumers WHERE service_name = ?').run(serviceName).changes;
    // Its cached responses go too: they are the retired service's data, and nothing would ever read them again.
    db.prepare('DELETE FROM service_cache WHERE service_name = ?').run(serviceName);
    const services = db.prepare('DELETE FROM services WHERE name = ?').run(serviceName).changes;
    return { services, serviceConsumers, serviceUsage };
  });
  return tx();
}


// ─────────────────── Retention: per-run I/O detail of old runs ───────────────────

export interface RunHistoryRetention {
  /** Runs that STARTED more than this many days ago are eligible. Default 90. */
  keepDays?: number;
  /** …unless they are among this many most recent runs of their workflow. Default 20. */
  keepRunsPerWorkflow?: number;
  /** Max rows deleted per call, so each call is one short write. Default 5000. */
  chunk?: number;
}

/**
 * Delete ONE chunk of per-run I/O detail belonging to old workflow runs, and say
 * whether more remains. "Per-run I/O detail" is `work_item_runs` (which items a
 * run touched, and what it recorded about them), `run_artifacts` and `run_inputs`.
 *
 * What is kept, always: the run itself (`workflow_runs`, its member `runs`, every
 * log line), and the `work_items` ledger. So an old run still shows its status,
 * stages, timings and logs; only its Inputs & Outputs lists go. A run is eligible
 * when it started more than `keepDays` ago AND is not among its workflow's
 * `keepRunsPerWorkflow` most recent runs AND is not running, so a workflow that
 * runs monthly keeps well over `keepDays` of detail.
 *
 * Why it exists: `work_item_runs` gains a row per item per run with no upper
 * bound (a library-wide workflow adds tens of thousands a day), and nothing ever
 * removed them. Deleting in small chunks keeps each write lock short, so jobs
 * running at the same time are never blocked for long; the caller loops until
 * `done`.
 */
export function pruneRunHistoryChunk(opts: RunHistoryRetention = {}): { deleted: number; done: boolean } {
  const keepDays = Math.max(1, opts.keepDays ?? 90);
  const keepRuns = Math.max(1, opts.keepRunsPerWorkflow ?? 20);
  const chunk = Math.max(1, opts.chunk ?? 5000);

  // The oldest eligible run that still has any detail left to delete.
  const target = db.prepare(`
    SELECT w.id AS id FROM workflow_runs w
    WHERE w.status <> 'running'
      AND w.started_at < datetime('now', ?)
      AND w.id NOT IN (
        SELECT w2.id FROM workflow_runs w2
        WHERE w2.workflow_name = w.workflow_name
        ORDER BY w2.started_at DESC, w2.rowid DESC
        LIMIT ?
      )
      AND (
        EXISTS (SELECT 1 FROM work_item_runs r WHERE r.workflow_run_id = w.id)
        OR EXISTS (SELECT 1 FROM run_artifacts a WHERE a.workflow_run_id = w.id)
        OR EXISTS (SELECT 1 FROM run_inputs i WHERE i.workflow_run_id = w.id)
      )
    ORDER BY w.started_at, w.rowid
    LIMIT 1
  `).get(`-${keepDays} days`, keepRuns) as { id: string } | undefined;
  if (!target) return { deleted: 0, done: true };

  const deleted = db.transaction((): number => {
    let n = db.prepare(`
      DELETE FROM work_item_runs WHERE rowid IN (
        SELECT rowid FROM work_item_runs WHERE workflow_run_id = ? LIMIT ?
      )
    `).run(target.id, chunk).changes;
    if (n < chunk) {
      // The big table is drained for this run; its small per-run records go in the same write.
      n += db.prepare('DELETE FROM run_artifacts WHERE workflow_run_id = ?').run(target.id).changes;
      n += db.prepare('DELETE FROM run_inputs WHERE workflow_run_id = ?').run(target.id).changes;
    }
    return n;
  }).immediate();
  return { deleted, done: false };
}

// ─────────────────── Retention: log lines of old runs ───────────────────

export interface LogRetention {
  /** Log lines written more than this many days ago are eligible. Default 42 (six weeks). */
  keepDays?: number;
  /** …unless they belong to one of this many most recent runs of their workflow. Default 5. */
  keepRunsPerWorkflow?: number;
  /** Max rows deleted per statement, so each call is one short write. Default 5000. */
  chunk?: number;
}

/**
 * Delete ONE chunk of old log lines (`run_logs`, then `workflow_run_logs`), and say
 * whether more remains. A line is eligible when it was written more than
 * `keepDays` ago AND its run is not among its workflow's `keepRunsPerWorkflow`
 * most recent runs, so the latest runs of a workflow that runs monthly, or that
 * has been switched off, always keep their logs.
 *
 * What is kept, always: the run rows themselves (status, stages, timings, the
 * recorded error and outcome) and the ledger. An old run page still says what
 * happened; it no longer has the line-by-line log.
 *
 * Why it exists: `run_logs` gained about a million lines a month and nothing
 * removed them, so by December 2026 it held 6.5 million lines back to August and
 * was the largest thing in the database. Deleting in small chunks keeps each
 * write lock short; the caller loops until `done`. The space is reused by later
 * writes. The file itself only shrinks after a manual `VACUUM`.
 */
export function pruneOldLogsChunk(opts: LogRetention = {}): { deleted: number; done: boolean } {
  const keepDays = Math.max(1, opts.keepDays ?? 42);
  const keepRuns = Math.max(1, opts.keepRunsPerWorkflow ?? 5);
  const chunk = Math.max(1, opts.chunk ?? 5000);
  const cutoff = `-${keepDays} days`;
  // The workflow runs whose logs are kept however old they are.
  const keptWorkflowRuns = `
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY workflow_name ORDER BY started_at DESC, rowid DESC) AS rn
      FROM workflow_runs
    ) WHERE rn <= ?`;

  return db.transaction((): { deleted: number; done: boolean } => {
    const stageLines = db.prepare(`
      DELETE FROM run_logs WHERE id IN (
        SELECT l.id FROM run_logs l
        WHERE l.ts < datetime('now', ?)
          AND l.run_id NOT IN (SELECT r.id FROM runs r WHERE r.workflow_run_id IN (${keptWorkflowRuns}))
        ORDER BY l.ts, l.id
        LIMIT ?
      )
    `).run(cutoff, keepRuns, chunk).changes;
    if (stageLines >= chunk) return { deleted: stageLines, done: false };
    // The big table is drained; the much smaller framework log goes the same way.
    const frameworkLines = db.prepare(`
      DELETE FROM workflow_run_logs WHERE id IN (
        SELECT l.id FROM workflow_run_logs l
        WHERE l.ts < datetime('now', ?)
          AND l.workflow_run_id NOT IN (${keptWorkflowRuns})
        ORDER BY l.ts, l.id
        LIMIT ?
      )
    `).run(cutoff, keepRuns, chunk).changes;
    return { deleted: stageLines + frameworkLines, done: frameworkLines < chunk };
  }).immediate();
}

// ─────────────────── Retention: unchanged item rows, usage meter, response cache ───────────────────

export interface UnchangedItemRetention {
  /** Runs that STARTED more than this many days ago are eligible. Default 7. */
  keepDays?: number;
  /** …unless they are among this many most recent runs of their workflow. Default 3. */
  keepRunsPerWorkflow?: number;
}

/**
 * The finished runs whose "looked at, nothing changed" rows may go, oldest first.
 * The sweep reads this once and visits each run once (see `pruneUnchangedItemsChunk`),
 * so a run with nothing to remove is not looked through again for every chunk.
 */
export function runsForUnchangedPrune(opts: UnchangedItemRetention = {}): string[] {
  const keepDays = Math.max(1, opts.keepDays ?? 7);
  const keepRuns = Math.max(1, opts.keepRunsPerWorkflow ?? 3);
  return (db.prepare(`
    SELECT id FROM (
      SELECT id, status, started_at, rowid AS rid,
             ROW_NUMBER() OVER (PARTITION BY workflow_name ORDER BY started_at DESC, rowid DESC) AS rn
      FROM workflow_runs
    )
    WHERE rn > ? AND status <> 'running' AND started_at < datetime('now', ?)
    ORDER BY started_at, rid
  `).all(keepRuns, `-${keepDays} days`) as { id: string }[]).map((r) => r.id);
}

/**
 * Delete ONE chunk of a run's `work_item_runs` rows that only say "this item was
 * looked at again and came out the same". Kept: every item the run changed, failed
 * or skipped, every row that names the upstream item it was made from, and rows
 * from before `changed` was recorded (it is NULL there, so they cannot be told
 * apart; they go with the rest of the run's detail in `pruneRunHistoryChunk`).
 *
 * Why it exists: the library-wide Plex stages re-record every file on every run.
 * By December 2026 that was two million rows that no page lists.
 */
export function pruneUnchangedItemsChunk(workflowRunId: string, chunk = 5000): { deleted: number; done: boolean } {
  const limit = Math.max(1, chunk);
  const deleted = db.prepare(`
    DELETE FROM work_item_runs WHERE rowid IN (
      SELECT rowid FROM work_item_runs
      WHERE workflow_run_id = ? AND changed = 0 AND status = 'success' AND input_job IS NULL
      LIMIT ?
    )
  `).run(workflowRunId, limit).changes;
  return { deleted, done: deleted < limit };
}

/** The meter must always cover the whole current month, or a monthly cap could be exceeded. */
const MIN_USAGE_KEEP_DAYS = 32;

/**
 * Delete ONE chunk of old `service_usage` rows (one per call to a service). The
 * meter is only ever read for the last minute, today and this month, so rows are
 * never removed before they are 32 days old, whatever is asked for.
 */
export function pruneServiceUsageChunk(opts: { keepDays?: number; chunk?: number } = {}): { deleted: number; done: boolean } {
  const keepDays = Math.max(MIN_USAGE_KEEP_DAYS, opts.keepDays ?? 62);
  const chunk = Math.max(1, opts.chunk ?? 5000);
  const deleted = db.prepare(`
    DELETE FROM service_usage WHERE id IN (
      SELECT id FROM service_usage WHERE ts < datetime('now', ?) ORDER BY id LIMIT ?
    )
  `).run(`-${keepDays} days`, chunk).changes;
  return { deleted, done: deleted < chunk };
}

/**
 * The rowids of the saved service responses last written before `cutoffIso`. The
 * responses of a PAID service are never included: they cost money to get again.
 * Read once per sweep, outside any write, because finding them means reading the
 * whole table.
 */
export function expiredServiceCacheRows(cutoffIso: string): number[] {
  return (db.prepare(`
    SELECT rowid AS id FROM service_cache
    WHERE cached_at < ? AND service_name NOT IN (SELECT name FROM services WHERE paid = 1)
  `).all(cutoffIso) as { id: number }[]).map((r) => r.id);
}

/** Delete these saved responses, leaving any that was refreshed since they were listed. */
export function deleteServiceCacheRows(rowids: number[], cutoffIso: string): number {
  const del = db.prepare('DELETE FROM service_cache WHERE rowid = ? AND cached_at < ?');
  return db.transaction((): number => rowids.reduce((n, id) => n + del.run(id, cutoffIso).changes, 0)).immediate();
}
