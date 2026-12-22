// orders.ts: when is another episode order certain? Shapes taken from the real library, December 2026.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOrdering, seasonReader, toEpisodeOrder, type EpisodeOrder, type OrderEntry, type ShowOrdering } from '../plex-rename/catalogue.js';
import { chooseOrder, type OrderFile } from './orders.js';

type E = [number, number, string, string, number?]; // season, number, title, aired, minutes
const order = (id: string, name: string, list: E[]): EpisodeOrder => ({ id, name, entries: list.map(([season, episode, title, aired, minutes = 28]) => ({ season, episode, title, aired, minutes })) });
const usual = (list: [number, number, string, number?][]): OrderEntry[] => list.map(([season, episode, title, minutes = 28]) => ({ season, episode, title, aired: `${season}x${episode}`, minutes }));
const file = (season: number, episode: number, evidenceName: string, minutes = 28, watched?: boolean): OrderFile => ({ key: `/${season}x${episode}`, evidenceName, minutes, watched, episodes: [{ ratingKey: '', season, episode, title: '' }] });
const offers = (...orders: EpisodeOrder[]): ShowOrdering => ({ value: '', offers: orders.map((o) => ({ value: `tmdbGroup-${o.id}`, name: o.name })) });

// Inside Job: TMDB files both parts as season 1, the files say season 2.
const AIRED = usual([[1, 1, 'Unpresidented'], [1, 2, 'Clone Gunman'], [1, 3, 'How Reagan Got Her Grove Back'], [1, 4, 'Whoas-Feratu']]);
const PARTS = order('p', 'Parts', [[1, 1, 'Unpresidented', '1x1'], [1, 2, 'Clone Gunman', '1x2'], [2, 1, 'How Reagan Got Her Grove Back', '1x3'], [2, 2, 'Whoas-Feratu', '1x4']]);
const inside = () => [file(1, 1, 'Inside.Job.S01E01.Unpresidented.1080p.mkv'), file(1, 2, 'Inside.Job.S01E02.Clone.Gunman.1080p.mkv'), file(2, 1, 'Inside Job (2021) - S02E01 - How Reagan Got Her Grove Back (1080p NF).mkv'), file(2, 2, 'Inside Job (2021) - S02E02 - Whoas-Feratu (1080p NF).mkv')];

test('a season the usual list does not have, and another order that has it', () => {
  const a = chooseOrder(inside(), AIRED, [PARTS], offers(PARTS));
  assert.equal(a.kind, 'switch');
  assert.ok(a.kind === 'switch' && a.order.name === 'Parts' && a.changed.length === 2);
});

test('the same numbers in another running order (Freaks and Geeks)', () => {
  const aired = usual([[1, 1, 'Pilot'], [1, 2, 'Tests and Breasts'], [1, 3, 'Kim Kelly Is My Friend']]);
  const dvd = order('d', 'DVD Order', [[1, 1, 'Pilot', '1x1'], [1, 2, 'Kim Kelly Is My Friend', '1x3'], [1, 3, 'Tests and Breasts', '1x2']]);
  const files = [file(1, 1, 'S01E01 - Pilot.mkv'), file(1, 2, 'S01E02 - Kim Kelly Is My Friend.mkv'), file(1, 3, 'S01E03 - Tests and Breasts.mkv')];
  assert.equal(chooseOrder(files, aired, [dvd], offers(dvd)).kind, 'switch');
  // Files that already follow the usual list are left alone, whatever else is on offer.
  assert.equal(chooseOrder([files[0], file(1, 2, 'S01E02 - Tests and Breasts.mkv'), file(1, 3, 'S01E03 - Kim Kelly Is My Friend.mkv')], aired, [dvd], offers(dvd)).kind, 'fine');
});

test('without a title there is no proof, however well the numbers fit (Dandadan)', () => {
  const files = inside().map((f) => (f.key.startsWith('/2') ? { ...f, evidenceName: 'Show.S02E01.1080p.mkv' } : f));
  const a = chooseOrder(files, AIRED, [PARTS], offers(PARTS));
  assert.equal(a.kind, 'person');
  assert.match(a.kind === 'person' ? a.problems[0] : '', /2 of the 2 file\(s\).*without a title/);
});

test('one file that does not fit is enough to stop', () => {
  const files = [...inside(), file(2, 3, 'Inside Job - S02E03 - A Bonus Episode.mkv')];
  const a = chooseOrder(files, AIRED, [PARTS], offers(PARTS));
  assert.equal(a.kind, 'person');
  assert.match(a.kind === 'person' ? a.problems[0] : '', /does not fit every file.*s02e03/);
});

test('a length that is far off, or a watched episode that would change, is for a person', () => {
  const long = inside();
  long[3].minutes = 56; // Solo Leveling s02e02: 47 minutes against 24
  assert.equal(chooseOrder(long, AIRED, [PARTS], offers(PARTS)).kind, 'person');
  const seen = inside();
  seen[2].watched = true;
  const a = chooseOrder(seen, AIRED, [PARTS], offers(PARTS));
  assert.match(a.kind === 'person' ? a.problems.join() : '', /watched mark/);
  const seenElsewhere = inside();
  seenElsewhere[0].watched = true; // an episode that stays what it is
  assert.equal(chooseOrder(seenElsewhere, AIRED, [PARTS], offers(PARTS)).kind, 'switch');
});

test('two orders: the same list twice is fine and the one by seasons wins, two different lists are a guess', () => {
  const twin = { ...PARTS, id: 's', name: 'Seasons' };
  const a = chooseOrder(inside(), AIRED, [PARTS, twin], offers(PARTS, twin));
  assert.ok(a.kind === 'switch' && a.order.name === 'Seasons');
  const aired = usual([[1, 1, 'Part One'], [1, 2, 'Part One']]);
  const x = order('x', 'X', [[2, 1, 'Part One', '1x1']]);
  const y = order('y', 'Y', [[2, 1, 'Part One', '1x2']]);
  const b = chooseOrder([file(2, 1, 'S02E01 - Part One.mkv')], aired, [x, y], offers(x, y));
  assert.match(b.kind === 'person' ? b.problems.join() : b.kind, /fits just as well/);
});

test('only orders Plex offers count, and foreign titles are not a reason to switch (Futurama in Italian)', () => {
  assert.equal(chooseOrder(inside(), AIRED, [PARTS], offers()).kind, 'fine');
  const files = [file(1, 1, 'S01E01 - Pilota spaziale.mkv'), file(1, 2, 'S01E02 - La serie ha inizio.mkv')];
  const aired = usual([[1, 1, 'Unpresidented'], [1, 2, 'Clone Gunman']]);
  assert.equal(chooseOrder(files, aired, [PARTS], offers(PARTS)).kind, 'fine');
});

test("reading Plex's setting and TMDB's order", async () => {
  const o = parseOrdering({ Preferences: { Setting: [{ id: 'showOrdering', value: 'tmdbGroup-p', enumValues: ':Library default|tmdbAiring:The Movie Database (Aired)|tvdbParts:TheTVDB (Parts Order (Netflix))|tmdbGroup-p:The Movie Database (Parts: one)' }] } })!;
  assert.deepEqual(o.offers.map((x) => x.value), ['', 'tmdbAiring', 'tvdbParts', 'tmdbGroup-p']);
  assert.equal(o.offers[3].name, 'The Movie Database (Parts: one)');
  assert.equal(parseOrdering({}), null);
  assert.equal(o.language, undefined);
  assert.equal(parseOrdering({ Preferences: { Setting: [{ id: 'showOrdering', value: '' }, { id: 'languageOverride', value: 'ja-JP' }] } })!.language, 'ja-JP');
  const g = toEpisodeOrder({ id: 'p', name: 'Parts', groups: [{ order: 2, episodes: [{ order: 0, name: 'A', runtime: null, season_number: 1, episode_number: 11 }] }] });
  assert.deepEqual(g.entries, [{ season: 2, episode: 1, title: 'A', minutes: undefined, aired: '1x11' }]);

  const usualSeason = async () => [{ season: 2, episode: 1, title: 'usual' }];
  const never = async () => { throw new Error('not asked for'); };
  assert.equal((await seasonReader(undefined, 1, usualSeason, never)(2))![0].title, 'usual');
  assert.equal((await seasonReader(o, 1, never, async (id) => { assert.equal(id, 'p'); return g; })(2))![0].title, 'A');
  assert.equal(await seasonReader({ value: 'tvdbParts', offers: [] }, 1, never, never)(2), null);
});
