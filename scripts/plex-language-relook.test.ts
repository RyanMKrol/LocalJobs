import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getWorkItem, markWorkItem } from '../src/db/store.js';
import type { EvaluateDetail, PlexMetadataItem, PlexStream } from '../src/workflows/plex-language-fix/types.js';
import { findFilesToRelook, reopen } from './plex-language-relook.js';

const choice = (streamId: number | null, label: string, languageTag?: string) => ({ streamId, label, languageTag, isExplicit: streamId !== null });

/** One file as the first three stages left it. `key` is its Plex id; its part id is 1. */
function seed(key: string, candidateLanguages: string[], evaluated: Partial<EvaluateDetail>) {
  const itemKey = `${key}::part1`;
  markWorkItem('plex-language-discover', itemKey, 'success', { detail: { name: key, itemRatingKey: key, partId: 1, type: 'movie', tmdbId: 1 } });
  markWorkItem('plex-language-resolve', itemKey, 'success', { detail: { name: key, originalLanguage: candidateLanguages[0], candidateLanguages } });
  markWorkItem('plex-language-evaluate', itemKey, 'success', {
    detail: { name: key, status: 'skip', currentAudio: choice(null, 'none'), currentSubtitle: choice(null, 'none'), ...evaluated },
  });
  return itemKey;
}

const item = (ratingKey: string, Stream: PlexStream[] | undefined, partId = 1): PlexMetadataItem => ({
  ratingKey, title: ratingKey, type: 'movie', Media: [{ id: 1, Part: [{ id: partId, Stream }] }],
});
const track = (id: number, languageTag: string, selected = false): PlexStream => ({ id, streamType: 2, index: id, languageTag, language: languageTag, selected });

test('only files that would change now, or that Plex still has to read, are picked and reopened', async () => {
  const cantonese = seed('rl-cantonese', ['cn'], { currentAudio: choice(1, 'French', 'fr') });
  const early = seed('rl-early', ['ja'], {});
  const dubOnly = seed('rl-dub-only', ['ja'], { currentAudio: choice(1, 'English', 'en') });
  const rightNow = seed('rl-right-now', ['ja'], {});
  const unread = seed('rl-unread', ['ja'], {});
  const gone = seed('rl-gone', ['ja'], {});
  const replaced = seed('rl-replaced', ['ja'], {});
  const settled = seed('rl-settled', ['ja'], { proposedAudio: choice(2, 'Japanese', 'ja') });

  const plex: Record<string, PlexMetadataItem> = {
    'rl-cantonese': item('rl-cantonese', [track(1, 'fr', true), track(2, 'zh')]),
    'rl-early': item('rl-early', [track(1, 'en', true), track(2, 'ja')]),
    'rl-dub-only': item('rl-dub-only', [track(1, 'en', true)]),
    'rl-right-now': item('rl-right-now', [track(1, 'en'), track(2, 'ja', true)]),
    'rl-unread': item('rl-unread', undefined),
    'rl-replaced': item('rl-replaced', [track(1, 'en', true), track(2, 'ja')], 99),
    // The owner picked English here after the job had set Japanese: his choice stays.
    'rl-settled': item('rl-settled', [track(1, 'en', true), track(2, 'ja')]),
  };
  const asked: string[] = [];
  const found = await findFilesToRelook(async (keys) => {
    asked.push(...keys);
    return keys.flatMap((k) => plex[k] ?? []);
  });

  assert.deepEqual(found.map((f) => f.itemKey).sort(), [cantonese, early, unread].sort());
  assert.deepEqual(found.find((f) => f.itemKey === cantonese), { itemKey: cantonese, name: 'rl-cantonese', now: 'fr', next: 'zh' });
  assert.equal(found.find((f) => f.itemKey === unread)?.next, null);
  assert.ok(!asked.includes('rl-settled'), 'a file that had its track is not looked up at all');

  assert.equal(reopen(found), 3);
  assert.equal(getWorkItem('plex-language-evaluate', cantonese), undefined);
  for (const key of [dubOnly, rightNow, gone, replaced, settled]) {
    assert.equal(getWorkItem('plex-language-evaluate', key)?.status, 'success', `${key} keeps its row`);
  }
});

test('Plex is asked in small groups, and each file once', async () => {
  for (let i = 0; i < 90; i++) seed(`rl-many-${i}`, ['ja'], {});
  const sizes: number[] = [];
  const asked: string[] = [];
  await findFilesToRelook(async (keys) => { sizes.push(keys.length); asked.push(...keys); return []; });
  assert.ok(Math.max(...sizes) <= 40);
  assert.equal(new Set(asked).size, asked.length);
});
