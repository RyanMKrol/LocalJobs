// Background retention sweep: trims the per-run I/O detail of old workflow runs and
// the log lines of old runs (see `pruneRunHistoryChunk` and `pruneOldLogsChunk` in
// the store for exactly what is and is not kept).
// Started once by the daemon; never run by a child job process.
import { config } from '../config.js';
import { pruneOldLogsChunk, pruneRunHistoryChunk } from '../db/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Pause between chunks, so a long sweep never holds the write lock back to back. */
const CHUNK_GAP_MS = 100;

let timer: NodeJS.Timeout | null = null;
let stopped = false;

/**
 * Run one chunk, waiting and trying again when the database is locked. A job
 * process or a manual script can hold the write lock for longer than the busy
 * timeout; without this, one such collision ended the whole sweep until the
 * next day (it did, on the first night the log trim ran). Any other error, or a
 * lock that outlasts every retry, is thrown.
 */
export async function withLockRetry<T>(fn: () => T, opts: { retries?: number; waitMs?: number } = {}): Promise<T> {
  const retries = opts.retries ?? 10;
  const waitMs = opts.waitMs ?? 3_000;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      const locked = /database is locked|SQLITE_BUSY/i.test(e instanceof Error ? `${e.message} ${(e as { code?: string }).code ?? ''}` : String(e));
      if (!locked || attempt >= retries) throw e;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** Run one full sweep (chunk after chunk until nothing is left). Resolves with rows deleted. */
export async function sweepRunHistory(log: (m: string) => void = () => {}): Promise<number> {
  let total = 0;
  for (;;) {
    if (stopped) break;
    const { deleted, done } = await withLockRetry(() => pruneRunHistoryChunk({
      keepDays: config.runHistoryKeepDays,
      keepRunsPerWorkflow: config.runHistoryKeepRuns,
    }));
    total += deleted;
    if (done) break;
    await new Promise((r) => setTimeout(r, CHUNK_GAP_MS));
  }
  if (total > 0) {
    log(
      `[retention] removed ${total} per-run I/O row(s) from workflow runs older than ${config.runHistoryKeepDays} days ` +
        `(always keeping each workflow's last ${config.runHistoryKeepRuns} runs; runs, logs and the ledger are untouched)`,
    );
  }
  return total;
}

/** Run one full sweep of old log lines (chunk after chunk). Resolves with lines deleted. */
export async function sweepOldLogs(log: (m: string) => void = () => {}): Promise<number> {
  let total = 0;
  for (;;) {
    if (stopped) break;
    const { deleted, done } = await withLockRetry(() => pruneOldLogsChunk({
      keepDays: config.logKeepDays,
      keepRunsPerWorkflow: config.logKeepRuns,
    }));
    total += deleted;
    if (done) break;
    await new Promise((r) => setTimeout(r, CHUNK_GAP_MS));
  }
  if (total > 0) {
    log(
      `[retention] removed ${total} log line(s) older than ${config.logKeepDays} days ` +
        `(always keeping the logs of each workflow's last ${config.logKeepRuns} runs; runs and the ledger are untouched)`,
    );
  }
  return total;
}

/**
 * Start the retention loop: a first sweep shortly after startup, then one a day.
 * A sweep that throws is logged and retried at the next tick; it never takes the
 * daemon down.
 */
export function startRetention(log: (m: string) => void = console.log): void {
  stopped = false;
  const tick = () => {
    const failed = (what: string) => (e: unknown) =>
      log(`[retention] ${what} sweep failed (will retry tomorrow): ${e instanceof Error ? e.message : e}`);
    // Independent of each other: one failing does not skip the other.
    sweepRunHistory(log)
      .catch(failed('run-history'))
      .then(() => sweepOldLogs(log))
      .catch(failed('log'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, DAY_MS);
        timer?.unref();
      });
  };
  timer = setTimeout(tick, 60_000);
  timer.unref();
}

export function stopRetention(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}
