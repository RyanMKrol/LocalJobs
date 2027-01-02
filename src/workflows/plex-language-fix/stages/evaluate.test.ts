// evaluate.ts tests — against a fake injected fetchItemDetail, never a real Plex server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Announcement } from '../../../engine/index.js';
import { announcingContext } from '../../../engine/testing/announce.js';
import { getWorkItem, markWorkItem } from '../../../db/store.js';
import type { DiscoverDetail, PlexMetadataItem, PlexStream, ResolveDetail } from '../types.js';
import { runEvaluate } from './evaluate.js';

const fakeCtx = () => announcingContext();

/** A context for one test's own files, so that other tests' rows stay out of it. */
function scopedCtx(prefix: string, sent: Announcement[] = [], logs: string[] = [], opts: { fails?: boolean } = {}) {
  return {
    ...announcingContext(sent, opts),
    rootAllowed: (root: string) => root.startsWith(prefix),
    log: (message: string, level = 'info') => { logs.push(`${level}: ${message}`); },
  };
}

/** What Plex answers for one file with these tracks. `undefined` is a file it has not read yet. */
const plexItem = (ratingKey: string, Stream: PlexStream[] | undefined): PlexMetadataItem => ({
  ratingKey, title: ratingKey, type: 'movie', Media: [{ id: 1, Part: [{ id: 1, Stream }] }],
});

function seed(itemKey: string, discover: DiscoverDetail, resolve: ResolveDetail) {
  markWorkItem('plex-language-discover', itemKey, 'success', { detail: discover });
  markWorkItem('plex-language-resolve', itemKey, 'success', { detail: resolve });
}

test('evaluate records "change" when the current selection does not match the resolved language', async () => {
  seed(
    'ev-m1::part1',
    { name: 'Amelie', itemRatingKey: 'ev-m1', partId: 1, type: 'movie', tmdbId: 1 },
    { name: 'Amelie', originalLanguage: 'fr', candidateLanguages: ['fr'] },
  );

  const detail: PlexMetadataItem = {
    ratingKey: 'ev-m1',
    title: 'Amelie',
    type: 'movie',
    Media: [
      {
        id: 1,
        Part: [
          {
            id: 1,
            Stream: [
              { id: 10, streamType: 2, index: 0, languageTag: 'en', selected: true },
              { id: 11, streamType: 2, index: 1, languageTag: 'fr', channels: 2, codec: 'ac3' },
            ],
          },
        ],
      },
    ],
  };

  await runEvaluate(fakeCtx(), { fetchItemDetail: async () => detail });

  const row = getWorkItem('plex-language-evaluate', 'ev-m1::part1');
  assert.equal(row?.status, 'success');
  const parsed = JSON.parse(row!.detail!);
  assert.equal(parsed.status, 'change');
  assert.equal(parsed.proposedAudio.streamId, 11);
  assert.equal(parsed.currentAudio.streamId, 10);
  console.log('  ✓ evaluate records "change" with current + proposed captured');
});

test('evaluate records "skip" when the current selection already matches', async () => {
  seed(
    'ev-m2::part1',
    { name: 'Le Fabuleux Destin', itemRatingKey: 'ev-m2', partId: 1, type: 'movie', tmdbId: 2 },
    { name: 'Le Fabuleux Destin', originalLanguage: 'fr', candidateLanguages: ['fr'] },
  );

  const detail: PlexMetadataItem = {
    ratingKey: 'ev-m2',
    title: 'Le Fabuleux Destin',
    type: 'movie',
    Media: [{ id: 1, Part: [{ id: 1, Stream: [{ id: 20, streamType: 2, index: 0, languageTag: 'fr', selected: true }] }] }],
  };

  await runEvaluate(fakeCtx(), { fetchItemDetail: async () => detail });

  const row = getWorkItem('plex-language-evaluate', 'ev-m2::part1');
  const parsed = JSON.parse(row!.detail!);
  assert.equal(parsed.status, 'skip');
  console.log('  ✓ evaluate records "skip" when already correct');
});

test('a second run does not re-evaluate an already-evaluated file', async () => {
  seed(
    'ev-m3::part1',
    { name: 'Amour', itemRatingKey: 'ev-m3', partId: 1, type: 'movie', tmdbId: 3 },
    { name: 'Amour', originalLanguage: 'fr', candidateLanguages: ['fr'] },
  );
  const detail: PlexMetadataItem = {
    ratingKey: 'ev-m3',
    title: 'Amour',
    type: 'movie',
    Media: [{ id: 1, Part: [{ id: 1, Stream: [{ id: 30, streamType: 2, index: 0, languageTag: 'fr', selected: true }] }] }],
  };

  // Scoped by ratingKey, not a raw call count: this repo's whole test suite shares
  // one scratch DB across every *.test.ts file, so runEvaluate may legitimately
  // process other sibling tests' pending backlog in the same call.
  const callsByRatingKey = new Map<string, number>();
  const fetchItemDetail = async (ratingKey: string) => {
    callsByRatingKey.set(ratingKey, (callsByRatingKey.get(ratingKey) ?? 0) + 1);
    return ratingKey === 'ev-m3' ? detail : undefined;
  };

  await runEvaluate(fakeCtx(), { fetchItemDetail });
  assert.equal(callsByRatingKey.get('ev-m3'), 1);
  await runEvaluate(fakeCtx(), { fetchItemDetail });
  assert.equal(callsByRatingKey.get('ev-m3'), 1, 'an already-evaluated file must never be re-fetched/re-evaluated');
  console.log('  ✓ a second evaluate run does not re-evaluate an already-evaluated file');
});

test('a file Plex has not read yet is left for the next run, not skipped for good', async () => {
  seed(
    'ev-new::part1',
    { name: 'Hyouka — S01E04', itemRatingKey: 'ev-new', partId: 1, type: 'show', tmdbId: 4, seasonEpisode: 'S01E04' },
    { name: 'Hyouka — S01E04', originalLanguage: 'ja', candidateLanguages: ['ja'] },
  );
  const sent: Announcement[] = [];
  const logs: string[] = [];

  await runEvaluate(scopedCtx('ev-new', sent, logs), { fetchItemDetail: async (k) => plexItem(k, undefined) });
  assert.equal(getWorkItem('plex-language-evaluate', 'ev-new::part1'), undefined, 'no row: a row would mean it was dealt with');
  assert.equal(sent.length, 0);
  assert.ok(logs.some((l) => l.startsWith('warn:') && l.includes('Hyouka — S01E04') && l.includes('next run')), logs.join('\n'));

  const tracks: PlexStream[] = [
    { id: 1, streamType: 2, index: 1, languageTag: 'en', selected: true },
    { id: 2, streamType: 2, index: 2, languageTag: 'ja' },
  ];
  await runEvaluate(scopedCtx('ev-new', sent), { fetchItemDetail: async (k) => plexItem(k, tracks) });
  const detail = JSON.parse(getWorkItem('plex-language-evaluate', 'ev-new::part1')!.detail!);
  assert.equal(detail.status, 'change');
  assert.equal(detail.proposedAudio.streamId, 2);
});

test('files without their original language are logged and announced together, once', async () => {
  for (const n of [1, 2]) {
    seed(
      `ev-dub${n}::part1`,
      { name: `Tehran — S03E0${n}`, itemRatingKey: `ev-dub${n}`, partId: 1, type: 'show', tmdbId: 5, seasonEpisode: `S03E0${n}` },
      // TMDB lists English among the spoken languages, so the English track is a match all the same.
      { name: `Tehran — S03E0${n}`, originalLanguage: 'he', candidateLanguages: ['he', 'en'] },
    );
  }
  const english: PlexStream[] = [{ id: 1, streamType: 2, index: 1, languageTag: 'en', selected: true }];
  const sent: Announcement[] = [];
  const logs: string[] = [];
  const fetchItemDetail = async (k: string) => plexItem(k, english);

  await runEvaluate(scopedCtx('ev-dub', sent, logs), { fetchItemDetail });
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /^Tehran S03 \(2 episodes\): made in Hebrew, the files have English/);
  assert.ok(logs.some((l) => l.startsWith('warn:') && l.includes('Tehran — S03E01') && l.includes('Hebrew')), logs.join('\n'));
  const detail = JSON.parse(getWorkItem('plex-language-evaluate', 'ev-dub1::part1')!.detail!);
  assert.equal(detail.status, 'skip');
  assert.deepEqual(detail.originalMissing, { original: 'he', present: ['en'], unlabelled: false });

  await runEvaluate(scopedCtx('ev-dub', sent), { fetchItemDetail });
  assert.equal(sent.length, 1, 'a file is told about once');
});

test('a file is not marked done when its warning could not be saved', async () => {
  seed(
    'ev-unsaved::part1',
    { name: 'Arco', itemRatingKey: 'ev-unsaved', partId: 1, type: 'movie', tmdbId: 6 },
    { name: 'Arco', originalLanguage: 'fr', candidateLanguages: ['fr'] },
  );
  const fetchItemDetail = async (k: string) => plexItem(k, [{ id: 1, streamType: 2, index: 1, languageTag: 'en', selected: true }]);
  await assert.rejects(runEvaluate(scopedCtx('ev-unsaved', [], [], { fails: true }), { fetchItemDetail }));
  assert.equal(getWorkItem('plex-language-evaluate', 'ev-unsaved::part1'), undefined);
});
