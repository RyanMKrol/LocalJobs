// identity.ts tests: real cases from the owner's library, cut down to the files that matter.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkShowIdentity, parseEvidenceName, type CatalogueEpisode, type Hold, type IdentityFile } from './identity.js';

const tmdb = (season: number, list: [number, string, number?][]): CatalogueEpisode[] =>
  list.map(([episode, title, minutes]) => ({ season, episode, title, minutes }));

/** [original file name, season, [episode number, Plex's title][], minutes] */
type Row = [string, number, [number, string][], number?];
const files = (rows: Row[]): IdentityFile[] =>
  rows.map(([evidenceName, season, eps, minutes], i) => ({
    key: `f${i}`,
    evidenceName,
    episodes: eps.map(([episode, title]) => ({ ratingKey: `${season}-${episode}`, season, episode, title, matched: true })),
    minutes,
  }));
const reasons = (holds: Map<string, Hold>, n: number) => Array.from({ length: n }, (_, i) => holds.get(`f${i}`)?.reason ?? 'ok');

const OFFICE_S6 = tmdb(6, [
  [3, 'The Promotion', 23], [4, 'Niagara', 45], [5, 'Mafia', 23], [6, 'The Lover', 23], [7, 'Koi Pond', 23],
  [16, 'The Delivery', 45], [17, "St. Patrick's Day", 23], [18, 'New Leads', 23], [19, 'Happy Hour', 23],
]);

test('names: every range spelling, and titles that only look like one', () => {
  const claims = (n: string) => parseEvidenceName(n).claimedEpisodes;
  assert.equal(claims('The Office (US) (2005) - S06E04-E05 - Niagara (1080p BluRay x265 Silence).mkv'), 2);
  assert.equal(claims("Avatar - The Last Airbender - S02E12&E13 - The Serpent's Pass, and The Drill.mkv"), 2);
  assert.equal(claims('Beavis and Butt-Head - S08E01E02 - Werewolves of Highland, Crying.mkv'), 2);
  assert.equal(claims('TMNT S05E21-S05E22 Something.mkv'), 2);
  assert.equal(claims('Show - S01E01-02 - Pilot.mkv'), 2);
  assert.equal(claims("Hell's Kitchen - S06E12 - 10 Chefs Compete.mkv"), 1, 'a title starting with a number is not a range');
  assert.equal(claims('Show.S01E05.1080p.WEB-DL.mkv'), 1);
  assert.equal(claims('Some Home Video.mkv'), null);

  const title = (n: string) => parseEvidenceName(n).title;
  assert.equal(title('The Office (US) (2005) - S06E20 - New Leads (1080p BluRay x265 Silence).mkv'), 'new leads');
  assert.equal(title('Pinky.and.the.Brain.S03E03.Brain.Noir.1080p.UPSCALED.DD.5.1.H.265.-EDGE2020.mkv'), 'brain noir');
  assert.equal(title('Show - S01E02 - Episode 2.mkv'), '', '"Episode 2" is no evidence');
  assert.equal(title('Show.S01E05.1080p.WEB-DL.mkv'), '');
});

test('The Office season 6: a double TMDB counts once shifts the season, and the whole season is held', () => {
  const f = files([
    ['The Office - S06E03 - The Promotion (1080p).mkv', 6, [[3, 'The Promotion']], 22],
    ['The Office - S06E04-E05 - Niagara (1080p).mkv', 6, [[4, 'Niagara'], [5, 'Mafia']], 43],
    ['The Office - S06E06 - Mafia (1080p).mkv', 6, [[6, 'The Lover']], 22],
    ['The Office - S06E07 - The Lover (1080p).mkv', 6, [[7, 'Koi Pond']], 22],
    ['The Office - S06E19 - St. Patrick\'s Day (1080p).mkv', 6, [[19, 'Happy Hour']], 22],
    ['The Office - S05E01 - Weight Loss (1080p).mkv', 5, [[1, 'Weight Loss']], 42],
  ]);
  const holds = checkShowIdentity(f, new Map([[6, OFFICE_S6]]));
  assert.deepEqual(reasons(holds, 6), ['season-on-hold', 'episode-count', 'wrong-episode', 'wrong-episode', 'wrong-episode', 'ok']);
  assert.match(holds.get('f4')!.detail, /title of s06e17/);
});

test('The Office season 6 once fixed: nothing is held, though the ORIGINAL numbers no longer match', () => {
  const f = files([
    ['The Office - S06E04-E05 - Niagara (1080p).mkv', 6, [[4, 'Niagara']], 43],
    ['The Office - S06E06 - Mafia (1080p).mkv', 6, [[5, 'Mafia']], 22],
    ['The Office - S06E17-E18 - The Delivery (1080p).mkv', 6, [[16, 'The Delivery']], 43],
    ['The Office - S06E20 - New Leads (1080p).mkv', 6, [[18, 'New Leads']], 22],
  ]);
  assert.deepEqual(reasons(checkShowIdentity(f, new Map([[6, OFFICE_S6]])), 4), ['ok', 'ok', 'ok', 'ok']);
});

test('a shifted season is caught from the length of its double even when no name carries a title', () => {
  const f = files([
    ['office.s06e04e05.1080p.mkv', 6, [[4, 'Niagara'], [5, 'Mafia']], 43],
    ['office.s06e06.1080p.mkv', 6, [[6, 'The Lover']], 22],
  ]);
  const holds = checkShowIdentity(f, new Map([[6, OFFICE_S6]]));
  assert.deepEqual(reasons(holds, 2), ['episode-count', 'season-on-hold']);
});

const AVATAR_S2 = tmdb(2, [[11, 'The Desert', 25], [12, "The Serpent's Pass", 25], [13, 'The Drill', 25], [14, 'City of Walls and Secrets', 25], [19, 'The Guru', 25], [20, 'The Crossroads of Destiny', 22]]);
const AVATAR_S3 = tmdb(3, [[14, 'The Boiling Rock (1)', 24], [15, 'The Boiling Rock (2)', 23], [17, 'The Ember Island Players', 25], [18, "Sozin's Comet: The Phoenix King (1)", 23], [19, "Sozin's Comet: The Old Masters (2)", 23], [20, "Sozin's Comet: Into the Inferno (3)", 23], [21, "Sozin's Comet: Avatar Aang (4)", 24]]);

test('Avatar: a file holding more episodes than its number says is held, its neighbours are not', () => {
  const f = files([
    ['Avatar - S02E11 - The Desert.mkv', 2, [[11, 'The Desert']], 25],
    ["Avatar - S02E12&E13 - The Serpent's Pass, and The Drill.mkv", 2, [[12, "The Serpent's Pass"]], 46],
    ['Avatar - S02E14 - City of Walls and Secrets.mkv', 2, [[14, 'City of Walls and Secrets']], 25],
    ['Avatar - S03E14 - The Boiling Rock.mkv', 3, [[14, 'The Boiling Rock (1)']], 46],
    ['Avatar - S03E17 - The Ember Island Players.mkv', 3, [[17, 'The Ember Island Players']], 25],
    ["Avatar - S03E18 - Sozin's Comet.mkv", 3, [[18, "Sozin's Comet: The Phoenix King (1)"]], 91],
  ]);
  const holds = checkShowIdentity(f, new Map([[2, AVATAR_S2], [3, AVATAR_S3]]));
  assert.deepEqual(reasons(holds, 6), ['ok', 'episode-count', 'ok', 'episode-count', 'ok', 'episode-count']);
  assert.match(holds.get('f1')!.detail, /s02e12 to s02e13/);
  assert.match(holds.get('f5')!.detail, /s03e18 to s03e21/, 'the last file of a season, four parts long');
});

test('Avatar once fixed: ranges are fine, and a name that is already TMDB\'s is not overwritten by an older Plex title', () => {
  const f = files([
    ["Avatar - The Last Airbender (2005) - s02e12-e13 - The Serpent's Pass & The Drill.mkv", 2, [[12, "The Serpent's Pass"], [13, 'The Drill']], 46],
    ['Avatar - The Last Airbender (2005) - s02e19-e20 - The Guru & The Crossroads of Destiny.mkv', 2, [[19, 'The Guru, and The Crossroads of Destiny'], [20, 'The Crossroads of Destiny']], 47],
    ['Avatar - The Last Airbender (2005) - s02e14 - City of Walls and Secrets.mkv', 2, [[14, 'City of Walls and Secrets']], 25],
  ]);
  const holds = checkShowIdentity(f, new Map([[2, AVATAR_S2]]));
  assert.deepEqual(reasons(holds, 3), ['ok', 'plex-out-of-date', 'ok']);
});

test('Parks and Recreation season 6: "01-02" on an entry TMDB counts once is allowed, the shifted files after it are not', () => {
  const s6 = tmdb(6, [[1, 'London', 44], [2, 'The Pawnee-Eagleton Tip-Off Classic', 22], [3, 'Doppelgängers', 22], [4, 'Gin It Up!', 22]]);
  const f = files([
    ['Parks - S06E01-E02 - London.mkv', 6, [[1, 'London']], 43],
    ['Parks - S06E03 - The Pawnee-Eagleton Tip Off Classic.mkv', 6, [[3, 'Doppelgängers']], 22],
    ['Parks - S06E04 - Doppelgangers.mkv', 6, [[4, 'Gin It Up!']], 22],
  ]);
  assert.deepEqual(reasons(checkShowIdentity(f, new Map([[6, s6]])), 3), ['season-on-hold', 'wrong-episode', 'wrong-episode']);
  assert.deepEqual(reasons(checkShowIdentity(f.slice(0, 1), new Map([[6, s6]])), 1), ['ok'], 'the double itself is right');
});

test('doubles that are right are left alone (two real entries, two segments, one title for both)', () => {
  const seinfeld = tmdb(9, [[21, 'The Clip Show (1)', 22], [22, 'The Clip Show (2)', 22], [23, 'The Finale (1)', 28], [24, 'The Finale (2)', 28]]);
  const s = files([
    ['Seinfeld - S09E21-E22 - The Clip Show (1080p).mkv', 9, [[21, 'The Clip Show (1)'], [22, 'The Clip Show (2)']], 45],
    ['Seinfeld - S09E23-E24 - The Finale (1080p).mkv', 9, [[23, 'The Finale (1)'], [24, 'The Finale (2)']], 56],
  ]);
  assert.equal(checkShowIdentity(s, new Map([[9, seinfeld]])).size, 0);

  const ed = tmdb(1, [[1, 'The Ed-Touchables', 11], [2, 'Nagged to Ed', 11], [3, 'Pop Goes the Ed', 11], [4, 'Over Your Ed', 11]]);
  const e = files([
    ['Ed Edd n Eddy - S01E01-E02 - The Ed-Touchables & Nagged to Ed.mkv', 1, [[1, 'The Ed-Touchables'], [2, 'Nagged to Ed']], 23],
    ['Ed Edd n Eddy - S01E03-E04 - Pop Goes the Ed & Over Your Ed.mkv', 1, [[3, 'Pop Goes the Ed'], [4, 'Over Your Ed']], 23],
  ]);
  assert.equal(checkShowIdentity(e, new Map([[1, ed]])).size, 0);
});

test('a short double in the middle of a season whose later files are proven right holds only itself', () => {
  const s6 = tmdb(6, [[13, 'The Scofflaw', 22], [14, 'The Highlights of 100 (1)', 22], [15, 'The Highlights of 100 (2)', 22], [16, 'The Beard', 22]]);
  const f = files([
    ['Seinfeld - S06E13 - The Scofflaw.mkv', 6, [[13, 'The Scofflaw']], 23],
    ['Seinfeld - S06E14-E15 - The Highlights of 100.mkv', 6, [[14, 'The Highlights of 100 (1)'], [15, 'The Highlights of 100 (2)']], 23],
    ['Seinfeld - S06E16 - The Beard.mkv', 6, [[16, 'The Beard']], 23],
  ]);
  assert.deepEqual(reasons(checkShowIdentity(f, new Map([[6, s6]])), 3), ['ok', 'episode-count', 'ok']);
});

test('an episode Plex did not match is held, and does not hold its neighbours', () => {
  const f = files([
    ['Friday Night Dinner - S02E06 - The Yoghurts.mkv', 2, [[6, 'The Yoghurts']], 24],
    ['Friday Night Dinner - S02E07 - Christmas.mkv', 2, [[7, 'Episode 7']], 24],
  ]);
  f[1].episodes[0].matched = false;
  assert.deepEqual(reasons(checkShowIdentity(f, new Map()), 2), ['ok', 'unmatched-episode']);
});

test('numeral titles (Samurai Jack) are compared by numeral, not by likeness', () => {
  const f = files([
    ['Samurai Jack - S01E05 - V Jack in Space.mkv', 1, [[5, 'VII']], 22],
    ['Samurai Jack - S01E06 - VI Jack and the Warrior Woman.mkv', 1, [[6, 'V']], 22],
    ['Samurai Jack - S01E07 - VII Jack and the Three Blind Archers.mkv', 1, [[7, 'VII']], 22],
  ]);
  const holds = checkShowIdentity(f, new Map());
  assert.equal(holds.get('f0')?.reason, 'wrong-episode', 'V is the title of s01e06');
  assert.equal(holds.get('f1')?.reason, 'season-on-hold', 'nothing is titled VI here, so its neighbour gives it away');
  assert.equal(checkShowIdentity(f.slice(2), new Map()).size, 0);
});

test('no evidence, no hold: names without titles and foreign titles go through as before', () => {
  const f = files([
    ['luther.s01e01.uncut.1080p.bluray.x264-ingot.mkv', 1, [[1, 'Episode 1']], 55],
    ['futurama.s01e01.pilota.spaziale.ITA.mkv', 1, [[1, 'Space Pilot 3000']], 22],
    ['futurama.s01e02.mkv', 1, [[2, 'The Series Has Landed']], 22],
  ]);
  assert.equal(checkShowIdentity(f, new Map()).size, 0);
});

test('TMDB is ignored for a season Plex numbers another way (per-show episode ordering)', () => {
  const aired = tmdb(1, [[1, 'Pilot', 45], [2, 'Beers and Weirs', 45], [3, 'Tricks and Treats', 45]]);
  const dvd = files([
    ['Show - S01E01 - Tricks and Treats.mkv', 1, [[1, 'Tricks and Treats']], 45],
    ['Show - S01E02 - Pilot.mkv', 1, [[2, 'Pilot']], 45],
    ['Show - S01E03 - Beers and Weirs.mkv', 1, [[3, 'Beers and Weirs']], 45],
  ]);
  assert.equal(checkShowIdentity(dvd, new Map([[1, aired]])).size, 0);
});

test('Plex showing only "Episode N" while TMDB has the title waits; specials and date-based shows are not length-checked', () => {
  const s1 = tmdb(1, [[1, 'The Beginning', 45], [2, 'The Middle', 45]]);
  const waiting = files([
    ['Show.S01E01.1080p.mkv', 1, [[1, 'The Beginning']], 45],
    ['Show.S01E02.1080p.mkv', 1, [[2, 'Episode 2']], 45],
  ]);
  assert.deepEqual(reasons(checkShowIdentity(waiting, new Map([[1, s1]])), 2), ['ok', 'plex-out-of-date']);

  const specials = tmdb(0, [[9, 'A Short', 24], [10, 'Another Short', 24]]);
  assert.equal(checkShowIdentity(files([['Show.S00E09.1080p.mkv', 0, [[9, 'A Short']], 99]]), new Map([[0, specials]])).size, 0);
  assert.equal(checkShowIdentity(files([['Daily.2016.01.05.mkv', 2016, [[5, 'January 5']], 60]]), new Map()).size, 0);
});
