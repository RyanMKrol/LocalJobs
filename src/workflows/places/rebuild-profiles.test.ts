// rebuildProfiles: a place whose profile was overwritten by a namesake gets a
// file of its own, written from the saved result, and nothing else is touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getWorkItem, markWorkItem } from '../../db/store.js';
import { placesConfig } from './config.js';
import { rebuildProfiles } from './rebuild-profiles.js';
import { profileOwner } from './stages/llm-enrich.js';

const result = (editorial: string) => ({ editorial, placeType: 'pub', cuisine: [], drinks: [], vibe: 'casual', priceBand: '££', seasonal: null, goodFor: [], knownFor: 'k', confidence: 'high' });
const place = (cid: string, placeId: string, city: string) => ({
  cid, placeId, status: 'success', enrichedAt: '2026-08-04T00:00:00.000Z', attempts: 1,
  data: { displayName: { text: 'The Royal Oak' }, formattedAddress: `1 High St, ${city}`, addressComponents: [{ longText: city, types: ['postal_town'] }] },
});

await test('a place overwritten by a namesake gets its own profile, from the saved result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'places-rebuild-'));
  const cfg = placesConfig as { enrichedOut: string; llmOut: string; markdownDir: string; placesOut: string };
  const orig = { ...cfg };
  cfg.enrichedOut = join(dir, 'enriched.json');
  cfg.llmOut = join(dir, 'llm-enriched.json');
  cfg.markdownDir = join(dir, 'markdown');
  cfg.placesOut = join(dir, 'places.json');
  try {
    mkdirSync(cfg.markdownDir);
    writeFileSync(cfg.enrichedOut, JSON.stringify({ generatedAt: '', enriched: { c1: place('c1', 'rb-pid-london', 'London'), c2: place('c2', 'rb-pid-bath', 'Bath') } }));
    writeFileSync(cfg.llmOut, JSON.stringify({
      'rb-pid-london': { placeId: 'rb-pid-london', cid: 'c1', name: 'The Royal Oak', at: '2026-08-04T00:00:00.000Z', result: result('the London one') },
      'rb-pid-bath': { placeId: 'rb-pid-bath', cid: 'c2', name: 'The Royal Oak', at: '2026-08-05T00:00:00.000Z', result: result('the Bath one') },
    }));
    // Bath was written second and took the file; both ledger rows point at it.
    const survivor = join(cfg.markdownDir, 'the-royal-oak.md');
    writeFileSync(survivor, '---\nname: "The Royal Oak"\nplaceId: rb-pid-bath\n---\n\nthe Bath one\n');
    for (const id of ['rb-pid-london', 'rb-pid-bath']) {
      markWorkItem('enrich-with-llm', id, 'success', { workflowRunId: null, rootKey: id === 'rb-pid-london' ? 'c1' : 'c2', detail: { name: 'The Royal Oak', markdown: survivor } });
    }

    const dry = rebuildProfiles({ apply: false });
    assert.deepEqual(dry.missing.map((m) => m.placeId), ['rb-pid-london']);
    assert.equal(dry.rebuilt, 0);
    assert.equal(readdirSync(cfg.markdownDir).length, 1, 'a dry run writes nothing');

    const applied = rebuildProfiles({ apply: true });
    assert.equal(applied.rebuilt, 1);
    const rebuilt = join(cfg.markdownDir, 'the-royal-oak-london.md');
    assert.equal(profileOwner(rebuilt), 'rb-pid-london');
    assert.match(readFileSync(rebuilt, 'utf8'), /the London one/);
    assert.match(readFileSync(survivor, 'utf8'), /the Bath one/, 'the surviving file is left alone');
    assert.match(JSON.parse(getWorkItem('enrich-with-llm', 'rb-pid-london')!.detail!).markdown, /the-royal-oak-london\.md$/, 'the ledger row points at the new file');
    assert.match(JSON.parse(getWorkItem('enrich-with-llm', 'rb-pid-bath')!.detail!).markdown, /the-royal-oak\.md$/);
    assert.equal(getWorkItem('enrich-with-llm', 'rb-pid-london')!.root_key, 'c1', 'lineage is kept');

    assert.equal(rebuildProfiles({ apply: true }).missing.length, 0, 'a second run finds nothing to do');
  } finally {
    Object.assign(cfg, orig);
  }
});
