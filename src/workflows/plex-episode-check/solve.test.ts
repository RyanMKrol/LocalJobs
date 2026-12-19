// solve.ts tests: real season shapes, no IO.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogueEpisode, IdentityFile } from '../plex-rename/identity.js';
import { solveSeason } from './solve.js';

const list = (season: number, rows: [number, string, number?][]): CatalogueEpisode[] => rows.map(([episode, title, minutes]) => ({ season, episode, title, minutes }));
/** [arrival name, season, what Plex shows, minutes] */
const files = (season: number, rows: [string, [number, string][], number?][]): IdentityFile[] =>
  rows.map(([evidenceName, eps, minutes], i) => ({ key: `f${i}`, evidenceName, minutes, episodes: eps.map(([episode, title]) => ({ ratingKey: `${episode}`, season, episode, title, matched: true })) }));
const numbers = (fs: IdentityFile[], c: CatalogueEpisode[]) => {
  const r = solveSeason(fs, c);
  return r.ok ? fs.map((f) => r.assigned.get(f.key)!.map((e) => e.episode).join('-')) : r.problems;
};

const OFFICE = list(6, [[3, 'The Promotion', 23], [4, 'Niagara', 45], [5, 'Mafia', 23], [6, 'The Lover', 23], [7, 'Koi Pond', 23]]);
const office = (): IdentityFile[] => files(6, [
  ['The Office - S06E03 - The Promotion.mkv', [[3, 'The Promotion']], 22],
  ['The Office - S06E04-E05 - Niagara (1080p).mkv', [[4, 'Niagara'], [5, 'Mafia']], 43],
  ['The Office - S06E06 - Mafia (1080p).mkv', [[6, 'The Lover']], 22],
  ['The Office - S06E07 - The Lover (1080p).mkv', [[7, 'Koi Pond']], 22],
]);

test('a double TMDB lists once takes one number, and the rest moves down, also in a season still being released', () => {
  assert.deepEqual(numbers(office(), OFFICE), ['3', '4', '5', '6']);
});

test('a double TMDB lists twice takes both numbers, when its name covers both', () => {
  const tmdb = list(2, [[1, 'The Serpents Pass', 24], [2, 'The Drill', 24], [3, 'City of Walls', 24]]);
  const avatar = files(2, [
    ['Avatar S02E01&E02 The Serpents Pass, and The Drill.mkv', [[1, 'The Serpents Pass']], 47],
    ['Avatar S02E03 City of Walls.mkv', [[3, 'City of Walls']], 24],
  ]);
  assert.deepEqual(numbers(avatar, tmdb), ['1-2', '3']);
  const parts = list(1, [[1, 'Boiling Rock (1)', 24], [2, 'Boiling Rock (2)', 24]]);
  assert.deepEqual(numbers(files(1, [['Show S01E01 Boiling Rock.mkv', [[1, 'Boiling Rock (1)']], 48]]), parts), ['1-2']);
});

test('a file long enough for two, whose name gives only one title, is not guessed at (Cow and Chicken)', () => {
  const tmdb = list(3, [[1, 'Horn Envy', 7], [2, 'Time Weasel', 7], [3, 'Going My Way', 7]]);
  const r = solveSeason(files(3, [['COW S03 E01 - Horn Envy.mp4', [[1, 'Horn Envy']], 15], ['COW S03 E02 - Going My Way.mp4', [[2, 'Time Weasel']], 8]]), tmdb);
  assert.equal(r.ok, false);
});

test('a name that lists three episodes is not cut to two because the file is short (CatDog)', () => {
  const tmdb = list(2, [[1, 'Send in the CatDog', 11], [2, 'Fishing For Trouble', 11], [3, 'Fetch', 11], [4, 'The End', 11], [5, 'Royal Dog', 11]]);
  const r = solveSeason(files(2, [
    ['CatDog - S02 E01-E03 - Send in the CatDog and Fishing For Trouble and Fetch.mp4', [[1, 'Send in the CatDog'], [2, 'Fishing For Trouble'], [3, 'Fetch']], 23],
    ['CatDog - S02 E04 - Royal Dog.mp4', [[4, 'The End']], 11],
  ]), tmdb);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.problems.join(), /reads like e01\+e02\+e03, but is only as long as e01\+e02/);
});

test('two files in each other\'s place are swapped', () => {
  const tmdb = list(1, [[1, 'Ben Stiller', 29], [2, 'Ross Kemp and Vinnie Jones', 29], [3, 'Kate Winslet', 29]]);
  const extras = files(1, [
    ['Extras S01E01 Ross Kemp.mkv', [[1, 'Ben Stiller']], 29],
    ['Extras S01E02 Ben Stiller.mkv', [[2, 'Ross Kemp and Vinnie Jones']], 29],
    ['Extras S01E03 Kate Winslet.mkv', [[3, 'Kate Winslet']], 29],
  ]);
  assert.deepEqual(numbers(extras, tmdb), ['2', '1', '3']);
});

test('one doubtful file leaves the whole season for a person', () => {
  const change = (i: number, over: Partial<IdentityFile>) => office().map((f, n) => (n === i ? { ...f, ...over } : f));
  const why = (fs: IdentityFile[], c = OFFICE) => {
    const r = solveSeason(fs, c);
    assert.equal(r.ok, false);
    return r.ok ? '' : r.problems.join(' ');
  };
  assert.match(why(change(3, { evidenceName: 'office.s06e07.1080p.mkv' })), /no title/);
  assert.match(why(change(3, { evidenceName: 'The Office - S06E07 - Something Else Entirely.mkv' })), /no episode with that title/);
  assert.match(why(change(3, { minutes: 60 })), /60 minutes, and TMDB says 23/);
  assert.match(why(change(3, { minutes: undefined })), /no running time/);
  assert.match(why(change(3, { evidenceName: 'The Office - S06E07 - Mafia.mkv' })), /both look like e05/);
  assert.match(why(office(), OFFICE.map((c) => ({ ...c, minutes: undefined }))), /TMDB says nothing/, 'no lengths on TMDB, no certainty');
  assert.match(why(office(), []), /no list/);
});

test('two episodes with the same title are a guess, not an answer', () => {
  const tmdb = list(1, [[1, 'Pilot', 22], [2, 'Home', 22], [3, 'Away', 22], [4, 'Home', 22]]);
  const r = solveSeason(files(1, [['X S01E01 Pilot.mkv', [[1, 'Pilot']], 22], ['X S01E02 Away.mkv', [[2, 'Home']], 22], ['X S01E03 Home.mkv', [[3, 'Away']], 22]]), tmdb);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.problems.join(), /could be e02 or e04|could be e04 or e02/);
});

test('a double is not cut down to one number when its length says it is more than that', () => {
  const tmdb = list(9, [[22, 'The Donor', 22], [23, 'In Barbados', 40], [24, 'The Flight Home', 40]]);
  const friends = files(9, [
    ['Friends - S09E22 - The Donor.mkv', [[22, 'The Donor']], 22],
    ['Friends - S09E23-E24 - In Barbados.mkv', [[23, 'In Barbados'], [24, 'The Flight Home']], 50],
  ]);
  const r = solveSeason(friends, tmdb);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.problems.join(), /too long for e23 alone, and e24 would have no file/);
});

test('a show Plex numbers in another order is not measured against the usual one', () => {
  const r = solveSeason(files(1, [['X S01E01 Alpha.mkv', [[1, 'Gamma']], 22], ['X S01E02 Beta.mkv', [[2, 'Delta']], 22]]), list(1, [[1, 'Alpha', 22], [2, 'Beta', 22]]));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.problems.join(), /another order/);
});
