// Background retention sweeps: trim the per-run I/O detail and log lines of old
// workflow runs, item rows that recorded no change, old service call counts and
// expired service responses (see the prune functions in `src/db/store/admin.ts` for
// exactly what is and is not kept).
// Started once by the daemon; never run by a child job process.
import { config } from '../config.js';
import {
  deleteServiceCacheRows, expiredServiceCacheRows, pruneOldLogsChunk, pruneRunHistoryChunk,
  pruneServiceUsageChunk, pruneUnchangedItemsChunk, runsForUnchangedPrune,
} from '../db/store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Pause between chunks, so a long sweep never holds the write lock back to back. */
const CHUNK_GAP_MS = 100;
const gap = () => new Promise((r) => setTimeout(r, CHUNK_GAP_MS));
/** Saved responses can be large, so fewer go in one write than the 5,000 small rows used elsewhere. */
const CACHE_CHUNK = 500;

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
 * Remove the "looked at, nothing changed" item rows of runs older than a week. Each
 * run is visited once. Resolves with rows deleted.
 */
export async function sweepUnchangedItems(log: (m: string) => void = () => {}): Promise<number> {
  let total = 0;
  for (const runId of runsForUnchangedPrune({ keepDays: config.unchangedItemKeepDays })) {
    for (;;) {
      if (stopped) return total;
      const { deleted, done } = await withLockRetry(() => pruneUnchangedItemsChunk(runId));
      total += deleted;
      if (deleted > 0) await gap();
      else await new Promise((r) => setImmediate(r));
      if (done) break;
    }
  }
  if (total > 0) {
    log(
      `[retention] removed ${total} unchanged-item row(s) from workflow runs older than ${config.unchangedItemKeepDays} days ` +
        '(items a run changed, failed or skipped are kept)',
    );
  }
  return total;
}

/** Remove old rows of the service call meter. Resolves with rows deleted. */
export async function sweepServiceUsage(log: (m: string) => void = () => {}): Promise<number> {
  let total = 0;
  for (;;) {
    if (stopped) break;
    const { deleted, done } = await withLockRetry(() => pruneServiceUsageChunk({ keepDays: config.serviceUsageKeepDays }));
    total += deleted;
    if (done) break;
    await gap();
  }
  if (total > 0) log(`[retention] removed ${total} service call record(s) older than ${config.serviceUsageKeepDays} days`);
  return total;
}

/** Remove expired responses of free services. Resolves with rows deleted. */
export async function sweepServiceCache(log: (m: string) => void = () => {}): Promise<number> {
  const cutoff = new Date(Date.now() - Math.max(1, config.serviceCacheKeepDays) * DAY_MS).toISOString();
  const rows = expiredServiceCacheRows(cutoff);
  let total = 0;
  for (let i = 0; i < rows.length && !stopped; i += CACHE_CHUNK) {
    total += await withLockRetry(() => deleteServiceCacheRows(rows.slice(i, i + CACHE_CHUNK), cutoff));
    await gap();
  }
  if (total > 0) {
    log(`[retention] removed ${total} saved service response(s) older than ${config.serviceCacheKeepDays} day(s) (paid services' responses are kept)`);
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
      .then(() => sweepUnchangedItems(log))
      .catch(failed('unchanged-item'))
      .then(() => sweepServiceUsage(log))
      .catch(failed('service-usage'))
      .then(() => sweepServiceCache(log))
      .catch(failed('service-cache'))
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
