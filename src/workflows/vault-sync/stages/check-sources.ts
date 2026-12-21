import type { JobContext } from '../../../core/types.js';
import { listWorkflowRunsForWorkflow } from '../../../db/store.js';
import { collectSources, toIso, type SyncSource } from '../status.js';

export interface SourceCheckResult {
  checked: number;
  /** Sources whose latest run did not succeed, as `name (status)`. */
  behind: string[];
}

export interface SourceCheckOpts {
  /** Override the source summaries (tests). Defaults to the store's run history. */
  sources?: SyncSource[];
  /** When the sources were last checked, ISO UTC (tests). Defaults to the last vault-sync run that got this far. */
  lastCheckedAt?: string | null;
}

/** `never` is a source that has not run yet and `cancelled` was the owner's doing. Neither is an error. */
const endedBadly = (s: SyncSource): boolean => s.status === 'partial' || s.status === 'failed';

/**
 * The sources that ended badly since they were last checked. Without the time
 * limit, a monthly source that failed once would make every daily run partial
 * until its next go. Pure.
 */
export function newlyBehind(sources: SyncSource[], lastCheckedAt: string | null): SyncSource[] {
  return sources.filter((s) => endedBadly(s)
    && (!lastCheckedAt || !s.last_run_at || Date.parse(s.last_run_at) > Date.parse(lastCheckedAt)));
}

/** End of the last vault-sync run that reached this stage (a failed one stopped before it). */
function previousCheck(): string | null {
  const run = listWorkflowRunsForWorkflow('vault-sync', 50).find((r) => r.status === 'success' || r.status === 'partial');
  return run ? toIso(run.finished_at) : null;
}

/** Throws, naming them, if any source ended badly since the last check. */
export function runSourceCheck(ctx: Pick<JobContext, 'log'>, opts: SourceCheckOpts = {}): SourceCheckResult {
  const sources = opts.sources ?? collectSources();
  const lastCheckedAt = opts.lastCheckedAt !== undefined ? opts.lastCheckedAt : previousCheck();
  const describe = (s: SyncSource): string => `${s.workflow} (${s.status})`;

  for (const s of sources) {
    ctx.log(`${s.workflow}: ${s.status}, last run ${s.last_run_at ?? 'never'}`, endedBadly(s) ? 'warn' : 'info');
  }
  const fresh = newlyBehind(sources, lastCheckedAt);
  if (fresh.length > 0) {
    throw new Error(`${fresh.length} of ${sources.length} source(s) did not finish cleanly: ${fresh.map(describe).join(', ')}. ` +
      'What they did finish was copied; see their own runs for the cause.');
  }
  const behind = sources.filter(endedBadly).map(describe);
  if (behind.length > 0) ctx.log(`Already reported by an earlier run: ${behind.join(', ')}`, 'warn');
  return { checked: sources.length, behind };
}
