// claude-warm tests. No real Claude CLI call and no real push: both are injected.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { QuotaExceededError } from '../../core/services.js';
import { isLoginError, isSubscriptionError, warm, type WarmDeps } from './claude-warm.job.js';

type ClaudeResult = { ok: boolean; text: string; rateLimited: boolean; error?: string };

function setup(call: () => Promise<ClaudeResult>, pushOk = true) {
  const logs: string[] = [];
  const pushes: { title: string; body: string; priority?: string }[] = [];
  const prompts: string[] = [];
  const deps: WarmDeps = {
    runClaude: async (prompt) => { prompts.push(prompt); return call(); },
    push: async (title, body, opts) => { pushes.push({ title, body, priority: opts?.priority }); return pushOk ? { ok: true } : { ok: false, error: 'ntfy is down' }; },
  };
  return { logs, pushes, prompts, run: () => warm({ log: (m: string) => { logs.push(m); } }, deps) };
}

describe('claude-warm', () => {
  it('sends the minimal prompt and reports warmed', async () => {
    const t = setup(async () => ({ ok: true, text: 'Hello!', rateLimited: false }));
    const result = await t.run();
    assert.deepEqual(t.prompts, ['hi']);
    assert.equal(result.outcome, 'warmed');
    assert.equal(t.pushes.length, 0);
    assert.ok(t.logs.some((l) => l.includes('succeeded')));
  });

  it('treats a rate limit as the window being open already', async () => {
    const t = setup(async () => ({ ok: false, text: '', rateLimited: true, error: 'claude usage limit reached' }));
    const result = await t.run();
    assert.equal(result.outcome, 'already-active');
    assert.equal(t.pushes.length, 0);
  });

  it('treats the service quota as the window being open already', async () => {
    const t = setup(async () => { throw new QuotaExceededError('claude-cli', 'daily', 100, 100); });
    assert.equal((await t.run()).outcome, 'already-active');
    assert.equal(t.pushes.length, 0);
  });

  it('reports an expired login and sends one high-priority push about it', async () => {
    const error = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const t = setup(async () => ({ ok: false, text: '', rateLimited: false, error }));
    const result = await t.run();
    assert.equal(result.outcome, 'login-expired');
    assert.equal(result.detail, error);
    assert.equal(t.pushes.length, 1);
    assert.equal(t.pushes[0].title, 'Claude login expired');
    assert.equal(t.pushes[0].priority, 'high');
    assert.ok(t.pushes[0].body.includes(error));
  });

  it('still reports the expired login when the push cannot be sent', async () => {
    const t = setup(async () => ({ ok: false, text: '', rateLimited: false, error: 'Please run /login' }), false);
    assert.equal((await t.run()).outcome, 'login-expired');
    assert.ok(t.logs.some((l) => l.includes('Could not send the push')));
  });

  it('reports a subscription the CLI cannot use and sends one high-priority push about it', async () => {
    const error = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings";
    const t = setup(async () => ({ ok: false, text: '', rateLimited: false, error }));
    const result = await t.run();
    assert.equal(result.outcome, 'subscription-problem');
    assert.equal(t.pushes.length, 1);
    assert.equal(t.pushes[0].title, 'Claude subscription problem');
    assert.equal(t.pushes[0].priority, 'high');
    assert.equal(isSubscriptionError(error), true);
    assert.equal(isSubscriptionError('claude timed out after 60000ms'), false);
  });

  it('reports any other error as failed, without a push', async () => {
    const t = setup(async () => { throw new Error('network failure'); });
    const result = await t.run();
    assert.equal(result.outcome, 'failed');
    assert.ok(result.detail?.includes('network failure'));
    assert.equal(t.pushes.length, 0);
  });

  it('recognises the ways the CLI says it is logged out', () => {
    for (const m of ['Failed to authenticate: OAuth session expired and could not be refreshed', 'Invalid API key · Please run /login', 'API Error: 401 unauthorized']) {
      assert.equal(isLoginError(m), true, m);
    }
    for (const m of ['claude timed out after 60000ms', 'network failure', 'spawn claude ENOENT']) {
      assert.equal(isLoginError(m), false, m);
    }
  });
});
