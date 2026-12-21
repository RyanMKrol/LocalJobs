import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { activeWorkflowRunId, listWorkflowRunsForWorkflow } from '../../db/store.js';

/**
 * The run report vault-sync leaves in the vault: `<vault>/.sync-status.json`.
 *
 * The export only copies items its sources finished, so a source that fails
 * every night (places running out of Gemini credits, say) still leaves a green
 * vault-sync behind it. This file says what the copy did AND how each source's
 * own latest run ended, so the SecondBrain chat app can show how fresh each
 * folder really is. It's written at the end of every run, failed ones included,
 * atomically (temp file then rename). Its reader is `chat/src/sync-status.ts`
 * in the SecondBrain repo; keep the two shapes in step (schema 1).
 */

export const STATUS_FILE = '.sync-status.json';

/** The six source workflows and the vault folders each one fills. */
export const SOURCE_WORKFLOWS: readonly { workflow: string; folders: string[] }[] = [
  { workflow: 'places', folders: ['Places'] },
  { workflow: 'perfumes', folders: ['Perfumes'] },
  { workflow: 'plex-profiles', folders: ['Plex/Movies', 'Plex/TV'] },
  { workflow: 'listening-digest', folders: ['Listening'] },
  { workflow: 'workouts-sync', folders: ['Workouts'] },
  { workflow: 'media-reviews', folders: ['Reviews/Books', 'Reviews/Movies', 'Reviews/TV', 'Reviews/Albums'] },
];

export type SourceState = 'success' | 'partial' | 'failed' | 'cancelled' | 'never';

export interface SyncSource {
  workflow: string;
  folders: string[];
  /** The latest FINISHED run (a run still going is skipped). `skipped` counts as success. */
  status: SourceState;
  last_run_at: string | null;
  /** The latest run that finished `success` or `skipped`. */
  last_success_at: string | null;
  end_reason: string | null;
}

export interface SyncStatus {
  schema: 1;
  run_id: string | null;
  started_at: string;
  finished_at: string;
  /** failed: the copy failed. partial: the copy worked but a source's latest run did not. */
  status: 'success' | 'partial' | 'failed';
  copy: { status: 'success' | 'failed'; synced: number; unchanged: number; failed: number; error?: string };
  sources: SyncSource[];
}

/** Minimal run shape this needs, so tests can hand rows in directly. */
export interface RunLike {
  status: string;
  started_at: string | null;
  finished_at: string | null;
  end_reason?: string | null;
}

/** SQLite's `datetime('now')` ("2026-12-21 07:30:00", UTC) to ISO 8601. */
export function toIso(ts: string | null | undefined): string | null {
  if (!ts) return null;
  const iso = ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z';
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

const OK = new Set(['success', 'skipped']);

/** Summarise one source from its runs, newest first. Pure. */
export function summariseSource(src: { workflow: string; folders: string[] }, runsNewestFirst: RunLike[]): SyncSource {
  const finished = runsNewestFirst.filter((r) => r.status !== 'running');
  const last = finished[0];
  const lastOk = finished.find((r) => OK.has(r.status));
  const status: SourceState = !last ? 'never'
    : OK.has(last.status) ? 'success'
    : last.status === 'partial' || last.status === 'failed' || last.status === 'cancelled' ? last.status
    : 'failed';
  return {
    workflow: src.workflow,
    folders: src.folders,
    status,
    last_run_at: last ? toIso(last.finished_at ?? last.started_at) : null,
    last_success_at: lastOk ? toIso(lastOk.finished_at ?? lastOk.started_at) : null,
    end_reason: last?.end_reason ?? null,
  };
}

/** Overall status from the copy result and the sources. Pure. */
export function overallStatus(copy: SyncStatus['copy'], sources: SyncSource[]): SyncStatus['status'] {
  if (copy.status === 'failed') return 'failed';
  return sources.every((s) => s.status === 'success') ? 'success' : 'partial';
}

/** Read the sources' run history from the store. */
export function collectSources(limit = 400): SyncSource[] {
  return SOURCE_WORKFLOWS.map((s) => summariseSource(s, listWorkflowRunsForWorkflow(s.workflow, limit)));
}

/** Build the report and write it into the vault, atomically. Returns what it wrote. */
export function writeSyncStatus(
  vaultDir: string,
  run: { startedAt: Date; copy: SyncStatus['copy'] },
  sources: SyncSource[] = collectSources(),
): SyncStatus {
  const status: SyncStatus = {
    schema: 1,
    run_id: activeWorkflowRunId('vault-sync') ?? null,
    started_at: run.startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    status: overallStatus(run.copy, sources),
    copy: run.copy,
    sources,
  };
  const dest = join(vaultDir, STATUS_FILE);
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n');
  renameSync(tmp, dest);
  return status;
}
