import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Claude-warmer: issue one minimal Claude CLI prompt at 06:00 and 16:00 daily.
 *
 * WHY: Claude accounts have a 5-hour rolling usage window. Firing at 16:00 starts
 * a fresh window that resets around 21:00, and firing at 06:00 covers daytime
 * starts. By the time you sit down to do intensive work, the usage window is
 * already a couple of hours old (not just-started), reducing the chance of running
 * out of usage credits mid-session. One tiny "hi" prompt is all it takes to start
 * the clock.
 *
 * No local quota cap is needed: the upstream Claude plan enforces its own limit.
 * If that limit is hit, the stage logs a warning and still succeeds. Any other
 * failure fails the run, and a lapsed Claude CLI login or an unusable
 * subscription also sends a push of its own (the run-end push is off), since
 * every workflow that uses Claude is about to fail for the same reason.
 */
const workflow: WorkflowDefinition = {
  name: 'claude-warmer',
  category: 'regular-maintenance',
  description:
    'Issue a minimal Claude CLI prompt at 06:00 and 16:00 daily to warm the 5-hour usage window. ' +
    'A plan limit is fine (the window is already open). An expired Claude CLI login, or a subscription it cannot use, fails the run and sends a push.',
  idempotencyNote: 'There\'s no idempotency tracking here — this is a simple twice-daily ping with no per-item state, so every run just fires again regardless of what happened before.',
  // 06:00, not the original 08:00: folded in from a dashboard override that had stood since July 2026.
  schedule: '0 6,16 * * *',
  maxConcurrency: 1,
  // A trivial twice-daily keep-alive ping isn't worth a push notification on every
  // success (folded in from a long-standing dashboard override). The stage sends
  // its own push when Claude cannot be used.
  notifyEnabled: false,
  jobs: [{ job: 'claude-warm' }],
};

export default workflow;
