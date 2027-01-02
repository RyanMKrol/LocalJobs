import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findOriginalMissing, missingOriginalsMessage } from './original-missing.js';
import type { PlexStream } from './types.js';

const audio = (...tags: (string | undefined)[]): PlexStream[] => tags.map((languageTag, i) => ({ id: i + 1, streamType: 2, index: i, languageTag }));

test('a French film with only an English track is missing its original', () => {
  assert.deepEqual(findOriginalMissing(audio('en'), 'fr'), { original: 'fr', present: ['en'], unlabelled: false });
});

test('a file that has the original language is not missing it, whatever else it has', () => {
  assert.equal(findOriginalMissing(audio('en-US', 'fr-FR'), 'fr'), null);
});

test('a Cantonese film (TMDB "cn") with a zh track is not missing it', () => {
  assert.equal(findOriginalMissing(audio('fr', 'zh'), 'cn'), null);
});

test('each language that is there is named once, without its region', () => {
  assert.deepEqual(findOriginalMissing(audio('en', 'en-GB', 'de'), 'zh')?.present, ['en', 'de']);
});

test('an English title with an unlabelled track is not reported: that is nearly always the English one', () => {
  assert.equal(findOriginalMissing(audio(undefined), 'en'), null);
});

test('a Japanese title with only an unlabelled track is reported as unlabelled', () => {
  assert.deepEqual(findOriginalMissing(audio(undefined), 'ja'), { original: 'ja', present: [], unlabelled: true });
});

test('nothing is reported when TMDB names no language, when the film is silent, or when there is no sound track', () => {
  assert.equal(findOriginalMissing(audio('en'), undefined), null);
  assert.equal(findOriginalMissing(audio('en'), 'xx'), null);
  assert.equal(findOriginalMissing([{ id: 1, streamType: 1 }], 'fr'), null);
});

test('the message for one film says what it was made in and what the file has', () => {
  const m = missingOriginalsMessage([{ name: 'Arco', missing: { original: 'fr', present: ['en'], unlabelled: false } }]);
  assert.equal(m.title, 'Original language missing: 1 title');
  assert.equal(m.body, 'Arco: made in French, the file has English\n\nThe label or the language from TMDB can be wrong, so listen before replacing a file.');
});

test('the episodes of one season are one line', () => {
  const missing = { original: 'he', present: ['en'], unlabelled: false };
  const m = missingOriginalsMessage([1, 2, 3].map((n) => ({ name: `Tehran — S03E0${n}`, seasonEpisode: `S03E0${n}`, missing })));
  assert.equal(m.title, 'Original language missing: 1 title');
  assert.equal(m.body.split('\n')[0], 'Tehran S03 (3 episodes): made in Hebrew, the files have English');
});

test('Cantonese, several languages and an unlabelled track are written out', () => {
  const m = missingOriginalsMessage([
    { name: 'A', missing: { original: 'cn', present: ['fr', 'en'], unlabelled: false } },
    { name: 'B — S01E05', seasonEpisode: 'S01E05', missing: { original: 'ja', present: [], unlabelled: true } },
    { name: 'C', missing: { original: 'ko', present: ['en'], unlabelled: true } },
  ]);
  assert.equal(m.title, 'Original language missing: 3 titles');
  assert.deepEqual(m.body.split('\n').slice(0, 3), [
    'A: made in Cantonese, the file has French and English',
    'B S01E05: made in Japanese, the file has a track with no language label',
    'C: made in Korean, the file has English and a track with no language label',
  ]);
});

test('a commentary does not count as having the original language', () => {
  const tracks = audio('fr', 'en');
  tracks[1].title = 'Commentary';
  assert.deepEqual(findOriginalMissing(tracks, 'en'), { original: 'en', present: ['fr'], unlabelled: false });
});

test('a track labelled "multiple languages" is not reported', () => {
  assert.equal(findOriginalMissing(audio('mul'), 'ko'), null);
});

test('a track labelled "no linguistic content" is not reported', () => {
  assert.equal(findOriginalMissing(audio('zxx'), 'en'), null);
});

test('a label that only says "unknown" counts as no label', () => {
  assert.equal(findOriginalMissing(audio('unk'), 'en'), null);
  assert.deepEqual(findOriginalMissing(audio('und'), 'ja'), { original: 'ja', present: [], unlabelled: true });
});
