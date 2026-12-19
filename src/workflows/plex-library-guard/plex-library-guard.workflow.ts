import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Daily safeguard against silent Plex library data loss: a full per-file
 * snapshot diffed run-over-run, alerting on any total-size decrease and on any
 * previously-seen file going missing. Built as a safety net while file-moving
 * workflows are developed. Supersedes plex-space-saver's old weekly shrink
 * alert (T519), which it replaces with a daily, per-file, zero-threshold check.
 *
 * Single stage, no DAG edge, no inputKeys() (audit style: inputs are discovered
 * live each run, not limitable). The stage declares two outputs, the per-run
 * report and the baseline snapshot.
 */
const workflow: WorkflowDefinition = {
  name: 'plex-library-guard',
  description:
    'Daily Plex library safeguard: snapshots every media file (title, path, size) and alerts with ' +
    'one urgent push if the total library size decreases or any previously-seen file disappears.',
  category: 'regular-maintenance',
  // Daily 03:00, so a loss is reported before the morning. It was 10:30 in the manifest and
  // 03:00 by dashboard override from August 2026; the override is now the default.
  schedule: '0 3 * * *',
  idempotencyNote:
    'Re-scans the whole library fresh every run and diffs it against the baseline the last ' +
    'successful run saved, so a re-run just compares against the latest baseline again. ' +
    'Each alert fires at most once per baseline via the already-alerted ledger; the baseline is ' +
    'only advanced after the alert path settles, so a failed run re-alerts on retry.',
  jobs: [{ job: 'plex-library-guard-scan' }],
};

export default workflow;
