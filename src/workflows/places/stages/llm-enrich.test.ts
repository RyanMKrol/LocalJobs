// llm-enrich.test.ts — T421: enrich-with-llm must throw at run end when this run's
// own tally shows any genuine per-item failure, so the run is recorded 'failed' and
// downstream stages don't spawn on incomplete data. Hermetic: global.fetch is
// monkey-patched — the @google/genai SDK's generateContent ultimately calls the
// bare global `fetch`, so no real network call happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JobContext } from '../../../core/types.js';
import { registerService } from '../../../core/services.js';
import { getWorkItem } from '../../../db/store.js';
import { llmConfig, placesConfig } from '../config.js';
import { readKept, writeKept } from '../kept.js';
import type { EnrichedFile, EnrichedPlace } from '../types.js';

function fakeCtx(): JobContext {
  return { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
}

function enrichedFile(cids: string[]): EnrichedFile {
  const enriched: Record<string, EnrichedPlace> = {};
  for (const cid of cids) {
    enriched[cid] = {
      cid, placeId: `place-${cid}`, status: 'success', enrichedAt: new Date(0).toISOString(),
      attempts: 1, data: { displayName: { text: `Place ${cid}` } },
    };
  }
  return { generatedAt: new Date(0).toISOString(), enriched };
}

function withTmpPaths<T>(fn: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'places-llm-'));
  const origEnrichedOut = placesConfig.enrichedOut;
  const origLlmOut = placesConfig.llmOut;
  const origMarkdownDir = placesConfig.markdownDir;
  const origPlacesOut = placesConfig.placesOut;
  const origKeepDir = placesConfig.keepDir;
  const origApiKey = llmConfig.apiKey;
  const origDryRun = llmConfig.dryRun;
  (placesConfig as { enrichedOut: string }).enrichedOut = join(dir, 'enriched.json');
  (placesConfig as { llmOut: string }).llmOut = join(dir, 'llm-enriched.json');
  (placesConfig as { markdownDir: string }).markdownDir = join(dir, 'markdown');
  (placesConfig as { placesOut: string }).placesOut = join(dir, 'places.json'); // absent — placesMeta stays empty
  (placesConfig as { keepDir: string }).keepDir = join(dir, 'keep');
  (llmConfig as { apiKey: string }).apiKey = 'test-key';
  (llmConfig as { dryRun: boolean }).dryRun = false;
  return fn().finally(() => {
    (placesConfig as { enrichedOut: string }).enrichedOut = origEnrichedOut;
    (placesConfig as { llmOut: string }).llmOut = origLlmOut;
    (placesConfig as { markdownDir: string }).markdownDir = origMarkdownDir;
    (placesConfig as { placesOut: string }).placesOut = origPlacesOut;
    (placesConfig as { keepDir: string }).keepDir = origKeepDir;
    (llmConfig as { apiKey: string }).apiKey = origApiKey;
    (llmConfig as { dryRun: boolean }).dryRun = origDryRun;
  });
}

/** Fake the Gemini HTTP call: return valid JSON prose for "good" cids, and
 *  JSON-free prose (which parseResult rejects) for "bad" ones, keyed by a
 *  marker baked into the request body's prompt text. */
function installFakeGeminiFetch(goodCids: string[]) {
  const original = global.fetch;
  global.fetch = (async (_url: string, init?: { body?: string }) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const isGood = goodCids.some((cid) => body.includes(`Place ${cid}`));
    const text = isGood ? JSON.stringify({ editorial: 'a real profile' }) : 'no json here, sorry';
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return () => { global.fetch = original; };
}

await test('runLlmEnrich throws naming the failed count when some places fail to LLM-enrich this run', async () => {
  await withTmpPaths(async () => {
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['t421-l-ok', 't421-l-bad'])));
    const restore = installFakeGeminiFetch(['t421-l-ok']);
    try {
      await assert.rejects(
        () => runLlmEnrich(fakeCtx()),
        (err: Error) => {
          assert.match(err.message, /1\/2 place\(s\) failed to LLM-enrich this run/);
          return true;
        },
      );
    } finally {
      restore();
    }
  });
});

await test('runLlmEnrich resolves normally when every place LLM-enriches successfully', async () => {
  await withTmpPaths(async () => {
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['t421-l-ok-1', 't421-l-ok-2'])));
    const restore = installFakeGeminiFetch(['t421-l-ok-1', 't421-l-ok-2']);
    try {
      await runLlmEnrich(fakeCtx()); // must not throw/reject
    } finally {
      restore();
    }
  });
});

await test('runLlmEnrich resolves normally (no throw) when the gemini service quota is already exhausted before any item is attempted', async () => {
  await withTmpPaths(async () => {
    // Force the pre-loop "quota already exhausted" soft-stop by registering a
    // zero-cap gemini service definition — QuotaExceededError fires on the very
    // first call, before any place is genuinely attempted; the failed tally stays
    // 0 so no throw should fire.
    registerService({ name: 'gemini', dailyCap: 0 });
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['t421-l-quota'])));
    await runLlmEnrich(fakeCtx()); // must not throw/reject
  });
});

/** Fake Gemini returning a real upstream error body with the given status. */
function installFakeGeminiError(status: number, message: string) {
  const original = global.fetch;
  global.fetch = (async () => new Response(
    JSON.stringify({ error: { code: status, message, status: 'RESOURCE_EXHAUSTED' } }),
    { status, headers: { 'content-type': 'application/json' } },
  )) as typeof fetch;
  return () => { global.fetch = original; };
}

await test('runLlmEnrich FAILS the run when Gemini reports depleted credits (permanent, not a soft stop)', async () => {
  await withTmpPaths(async () => {
    // Register a generous cap so the LOCAL quota never fires — the stop must come
    // from the upstream refusal alone.
    registerService({ name: 'gemini', dailyCap: 1000, monthlyCap: 10_000 });
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['perm-1', 'perm-2'])));
    // The verbatim message from the 2026-09-06 places run log.
    const restore = installFakeGeminiError(
      429,
      'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects '
      + 'to manage your project and billing. Learn more at https://ai.google.dev/gemini-api/docs/billing#prepay. ',
    );
    try {
      await assert.rejects(
        () => runLlmEnrich(fakeCtx()),
        (err: Error) => {
          assert.match(err.message, /permanently unavailable/i, `expected a permanent-failure throw, got: ${err.message}`);
          return true;
        },
        'depleted credits must FAIL the run — a soft stop here is what hid the outage for 18 nights',
      );
    } finally {
      restore();
    }
  });
});

await test('runLlmEnrich still soft-stops (no throw) on an ordinary 429 rate limit', async () => {
  await withTmpPaths(async () => {
    registerService({ name: 'gemini', dailyCap: 1000, monthlyCap: 10_000 });
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['transient-1'])));
    const restore = installFakeGeminiError(429, 'Quota exceeded for quota metric requests. Retry shortly.');
    try {
      await runLlmEnrich(fakeCtx()); // transient → graceful stop, must NOT throw
    } finally {
      restore();
    }
  });
});

/** A fetch that counts its calls and answers with a valid profile. */
function installCountingGeminiFetch() {
  const original = global.fetch;
  const state = { calls: 0 };
  global.fetch = (async () => {
    state.calls++;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ editorial: 'written by a real call' }) }] } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { state, restore: () => { global.fetch = original; } };
}

await test('a place with a kept Gemini result is rebuilt from it with no call, even though the ledger has never seen it', async () => {
  await withTmpPaths(async () => {
    registerService({ name: 'gemini', dailyCap: 1000, monthlyCap: 10_000 });
    const { runLlmEnrich, PROMPT_VERSION } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['kept-1', 'fresh-1'])));
    // What a reset leaves behind: no ledger row, no llm-enriched.json, no markdown. Only the kept result.
    writeKept('gemini', 'place-kept-1', {
      placeId: 'place-kept-1', cid: 'kept-1', name: 'Place kept-1', promptVersion: PROMPT_VERSION, at: '2026-08-04T03:00:00.000Z',
      result: { editorial: 'paid for in August', placeType: 'bar', cuisine: [], drinks: [], vibe: 'casual', priceBand: '££', seasonal: null, goodFor: [], knownFor: 'k', confidence: 'high' },
    });
    const { state, restore } = installCountingGeminiFetch();
    try {
      await runLlmEnrich(fakeCtx());
    } finally {
      restore();
    }
    assert.equal(state.calls, 1, 'only the place with no kept result is sent to Gemini');
    assert.equal(getWorkItem('enrich-with-llm', 'place-kept-1')?.status, 'success');
    const md = readFileSync(join(placesConfig.markdownDir, 'place-kept-1.md'), 'utf8');
    assert.match(md, /paid for in August/, 'the profile is rebuilt from the kept result');
    const store = JSON.parse(readFileSync(placesConfig.llmOut, 'utf8'));
    assert.equal(store['place-kept-1'].at, '2026-08-04T03:00:00.000Z', 'the result keeps the date it was paid for');
    // And the place that did need a call is kept from now on.
    const fresh = readKept<{ result: { editorial: string }; promptVersion: string }>('gemini', 'place-fresh-1');
    assert.equal(fresh?.result.editorial, 'written by a real call');
    assert.equal(fresh?.promptVersion, PROMPT_VERSION);
  });
});

await test('a kept result written with another prompt version is not reused', async () => {
  await withTmpPaths(async () => {
    registerService({ name: 'gemini', dailyCap: 1000, monthlyCap: 10_000 });
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify(enrichedFile(['oldprompt-1'])));
    writeKept('gemini', 'place-oldprompt-1', { placeId: 'place-oldprompt-1', cid: 'oldprompt-1', name: 'x', promptVersion: 'v0', at: '2026-01-01T00:00:00.000Z', result: { editorial: 'old prompt' } });
    const { state, restore } = installCountingGeminiFetch();
    try {
      await runLlmEnrich(fakeCtx());
    } finally {
      restore();
    }
    assert.equal(state.calls, 1);
  });
});

await test('results already in llm-enriched.json are copied to the kept folder, on a run with nothing else to do', async () => {
  await withTmpPaths(async () => {
    const { runLlmEnrich } = await import('./llm-enrich.js');
    writeFileSync(placesConfig.enrichedOut, JSON.stringify({ generatedAt: '', enriched: {} }));
    writeFileSync(placesConfig.llmOut, JSON.stringify({
      'place-backfill-1': { placeId: 'place-backfill-1', cid: 'backfill-1', name: 'Backfill', at: '2026-09-01T00:00:00.000Z', result: { editorial: 'from before' } },
    }));
    await runLlmEnrich(fakeCtx());
    assert.equal(readKept<{ result: { editorial: string } }>('gemini', 'place-backfill-1')?.result.editorial, 'from before');
  });
});

await test('two places with the same name get a profile file each, and keep it on a later write', async () => {
  const { profilePath, profileOwner } = await import('./llm-enrich.js');
  const dir = mkdtempSync(join(tmpdir(), 'places-names-'));
  const write = (name: string, city: string, placeId: string) => {
    const path = profilePath(dir, name, city, placeId, 'cid');
    writeFileSync(path, `---\nname: "${name}"\nplaceId: ${placeId}\n---\n`);
    return path;
  };
  const first = write('The Royal Oak', 'London', 'ChIJ-aaaaaaaa1');
  const second = write('The Royal Oak', 'Bath', 'ChIJ-bbbbbbbb2');
  const third = write('The Royal Oak', 'Bath', 'ChIJ-cccccccc3');
  assert.equal(first, join(dir, 'the-royal-oak.md'));
  assert.equal(second, join(dir, 'the-royal-oak-bath.md'));
  assert.equal(third, join(dir, 'the-royal-oak-bath-ccccccc3.md'));
  assert.equal(profileOwner(first), 'ChIJ-aaaaaaaa1');
  // Writing again never moves a place to another file.
  assert.equal(write('The Royal Oak', 'Bath', 'ChIJ-bbbbbbbb2'), second);
  assert.equal(write('The Royal Oak', 'London', 'ChIJ-aaaaaaaa1'), first);
  assert.equal(write('The Royal Oak', 'Bath', 'ChIJ-cccccccc3'), third);
  assert.equal(readdirSync(dir).length, 3);
  assert.ok(existsSync(first) && existsSync(second) && existsSync(third));
});

await test('gemini service is configured with 22-hour cacheTtlMs (T505)', async () => {
  const { default: geminiService } = await import('../../../services/gemini.service.js');
  assert.equal(geminiService.cacheTtlMs, 79_200_000, 'gemini service must have cacheTtlMs = 79_200_000 (22 hours)');
});
