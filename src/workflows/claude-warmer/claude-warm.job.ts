import { defineStage, fromChecks, inlineArtifact, type JobContext } from '../../engine/index.js';
import { runClaude } from '../../services/claude.js';
import { push } from '../../core/notifier.js';
import { QuotaExceededError } from '../../core/services.js';

const WARM_MODEL = 'claude-haiku-4-5-20251001';
const WARM_PROMPT = 'hi';

/** What one warm attempt did. */
export interface WarmResult {
  /**
   * `warmed`: the call went through. `already-active`: a limit was hit, so the window is open
   * anyway. `login-expired`: the Claude CLI is logged out. `subscription-problem`: the CLI says
   * it cannot use the subscription. `failed`: the call errored some other way. The last three
   * fail the run, and the two before `failed` also send a push.
   */
  outcome: 'warmed' | 'already-active' | 'login-expired' | 'subscription-problem' | 'failed';
  model: string;
  detail?: string;
  at: string;
}

const OUTCOMES = ['warmed', 'already-active', 'login-expired', 'subscription-problem', 'failed'];

/** The stage has no file to write: its product is the fact that it tried, and how that went. */
export const warmResult = inlineArtifact<WarmResult>({
  key: 'claude-warm-result',
  description: 'How this warm attempt went: warmed, already active (a limit was hit), login expired, subscription problem, or failed.',
  check: (v) => fromChecks([{ label: 'a known outcome', ok: OUTCOMES.includes(v?.outcome), actual: String(v?.outcome) }]),
  summary: (v) => `${v.outcome} (${v.model})`,
});

/**
 * Whether an error from the Claude CLI means it is logged out. The CLI's login
 * lapses about every four weeks ("Failed to authenticate: OAuth session expired
 * and could not be refreshed"), and until someone logs in again every workflow
 * that uses Claude fails.
 */
export function isLoginError(message: string): boolean {
  return /failed to authenticate|oauth|session expired|not logged in|\/login|unauthori[sz]ed|\b401\b|invalid api key/i.test(message);
}

/**
 * Whether an error from the Claude CLI means the account cannot be used at all
 * ("Claude Code can't use your Claude subscription, usually because a payment is
 * past due"). That is what failed every Claude workflow on 1 December 2026.
 */
export function isSubscriptionError(message: string): boolean {
  return /can't use your claude subscription|cannot use your claude subscription|payment is past due|subscription (has )?(expired|ended|lapsed)|billing/i.test(message);
}

/** What `warm` needs from outside, so a test can replace both. */
export interface WarmDeps {
  runClaude?: typeof runClaude;
  push?: typeof push;
}

/**
 * Make the warm call and say how it went. A limit is fine (the window is open).
 * An expired login or an unusable subscription sends a push of its own, because
 * this workflow's run-end push is switched off and the warm call is the first
 * thing to notice that Claude cannot be used.
 */
export async function warm(ctx: Pick<JobContext, 'log'>, deps: WarmDeps = {}): Promise<WarmResult> {
  const call = deps.runClaude ?? runClaude;
  const send = deps.push ?? push;
  const done = (outcome: WarmResult['outcome'], detail?: string): WarmResult =>
    ({ outcome, model: WARM_MODEL, ...(detail ? { detail } : {}), at: new Date().toISOString() });
  const failed = async (error: string): Promise<WarmResult> => {
    const subscription = isSubscriptionError(error);
    if (!subscription && !isLoginError(error)) {
      ctx.log(`Claude warm call failed (model: ${WARM_MODEL}): ${error}`, 'error');
      return done('failed', error);
    }
    const what = subscription ? 'cannot use the Claude subscription' : 'is logged out';
    ctx.log(`The Claude CLI ${what} (model: ${WARM_MODEL}): ${error}`, 'error');
    const sent = await send(
      subscription ? 'Claude subscription problem' : 'Claude login expired',
      `The Claude CLI on the Mac Mini ${what}, so every workflow that uses Claude will fail until ` +
        (subscription ? 'that is sorted out (see claude.ai/settings).' : 'someone logs in again (run "claude" there, then /login).') +
        ` The error was: ${error}`,
      { priority: 'high', tags: 'warning', job: 'claude-warmer' },
    );
    ctx.log(sent.ok ? 'Sent a push about it' : `Could not send the push about it: ${sent.error ?? 'unknown error'}`, sent.ok ? 'info' : 'warn');
    return done(subscription ? 'subscription-problem' : 'login-expired', error);
  };

  ctx.log(`Sending warm prompt to Claude (model: ${WARM_MODEL}): "${WARM_PROMPT}"`);
  try {
    const result = await call(WARM_PROMPT, WARM_MODEL);
    if (result.rateLimited) {
      ctx.log(`Claude usage/rate limit reached (model: ${WARM_MODEL}), so the window is already active (${result.error ?? ''})`, 'warn');
      return done('already-active', result.error);
    }
    if (!result.ok) return await failed(result.error ?? 'unknown error');
    ctx.log(`Warm call succeeded (model: ${WARM_MODEL}): the usage window is active.`);
    return done('warmed');
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      ctx.log(`claude-cli service quota exceeded (model: ${WARM_MODEL}, upstream plan limit), so the window is already active: ${err.message}`, 'warn');
      return done('already-active', err.message);
    }
    return await failed(String(err));
  }
}

export default defineStage({
  name: 'claude-warm',
  description:
    'Sends one minimal "hi" prompt to a small, cheap Claude model purely to start the ' +
    'account\'s 5-hour rolling usage window. Claude plans meter usage in rolling windows, so ' +
    'because this workflow runs at 06:00 and 16:00 every day, a window is already a couple of ' +
    'hours old by the time intensive work starts, and it resets sooner than one opened by that ' +
    'work itself would. This job enforces no local quota or spend cap of its own: the upstream ' +
    'Claude plan is the only limit. A rate limit or quota ceiling is an expected outcome: it is ' +
    'logged as a warning and the run ends cleanly, since a limit being hit means the usage window ' +
    'is already active, which is all this job is for. Any other error fails the run. When the ' +
    'error says the Claude CLI is logged out, or cannot use the subscription, the stage also sends ' +
    'a high-priority push saying so, because every workflow that uses Claude will fail until that ' +
    'is put right. What happened (warmed, already active, login expired, subscription problem, or ' +
    'failed) is recorded as the stage\'s output.',
  timeoutMs: 60_000,
  maxRetries: 0,
  outputs: { result: { artifact: warmResult } },
  async run(ctx) {
    const result = await warm(ctx);
    ctx.output('result').write(result);
    if (result.outcome === 'login-expired') throw new Error(`The Claude CLI login has expired: ${result.detail}`);
    if (result.outcome === 'subscription-problem') throw new Error(`The Claude CLI cannot use the subscription: ${result.detail}`);
    if (result.outcome === 'failed') throw new Error(`The warm call failed: ${result.detail}`);
  },
});
