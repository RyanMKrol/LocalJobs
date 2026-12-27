import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isWorkItemDone } from '../../../db/store.js';
import type { Announcement } from '../../../engine/index.js';
import { announcingContext } from '../../../engine/testing/announce.js';
import type { Suggestion, SuggestionsFile } from '../types.js';
import { NOTIFY_JOB, runNotify, suggestionKey } from './notify.js';

const report = join(mkdtempSync(join(tmpdir(), 'collection-check-')), 'reports', 'r.md');
const s = (collection: string, tmdbId: number, title: string, year: number): Suggestion => ({ collectionKey: `c-${collection}`, collection, tmdbId, title, year, reason: 'same series as X and Y' });
const file = (suggestions: Suggestion[], unmatchedRules: string[] = []): SuggestionsFile => ({ generatedAt: 'now', collectionsChecked: 5, filmsChecked: 9, filmsWithoutTmdb: [], suggestions, unmatchedRules });
const run = (f: SuggestionsFile) => { const sent: Announcement[] = []; return { digest: runNotify(announcingContext(sent), f, report), sent }; };

const p2 = s('Predator', 9991, 'Predator 2', 1990), p3 = s('Predator', 9992, 'Predators', 2010), toy = s('Pixar Animations', 9993, 'Toy Story 5', 2026);

test('notify: one message for everything new, then silence, then only what is new', () => {
  const first = run(file([toy, p2]));
  assert.deepEqual(first.sent.map((m) => [m.title, m.body]), [['2 films may belong in your collections', 'Pixar Animations: Toy Story 5 (2026)\nPredator: Predator 2 (1990)']]);
  assert.match(readFileSync(report, 'utf8'), /## Predator\n\n- Predator 2 \(1990\): same series as X and Y \(new\)/);

  const second = run(file([toy, p2]));
  assert.deepEqual([second.sent.length, second.digest.announced, second.digest.alreadyAnnounced], [0, 0, 2]);
  assert.doesNotMatch(readFileSync(report, 'utf8'), /\(new\)/);

  assert.deepEqual(run(file([p2, p3])).sent.map((m) => [m.title, m.body]), [['1 film may belong in your collections', 'Predator: Predators (2010)']]);
});

test('notify: nothing to say is silent, and the report says so', () => {
  assert.equal(run(file([])).sent.length, 0);
  assert.match(readFileSync(report, 'utf8'), /All 5 collections checked are up to date/);
});

test('notify: a rule whose collection is gone is mentioned once', () => {
  const m = run(file([], ['Spiderman'])).sent;
  assert.deepEqual([m.length, m[0].title], [1, 'A collection rule needs updating']);
  assert.match(m[0].body, /No collection is called "Spiderman" any more/);
  assert.equal(run(file([], ['Spiderman'])).sent.length, 0);
});

test('notify: a message that could not be saved leaves the film to be announced next time', () => {
  const lost = s('Saw', 9994, 'Saw XI', 2027);
  assert.throws(() => runNotify(announcingContext([], { fails: true }), file([lost]), report));
  assert.equal(isWorkItemDone(NOTIFY_JOB, suggestionKey(lost), 1), false);
});
