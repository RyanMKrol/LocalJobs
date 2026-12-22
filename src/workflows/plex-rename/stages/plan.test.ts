// plan.ts tests — injected discover rows, real naming engine, scratch-DB ledger.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../../core/types.js';
import { getWorkItem } from '../../../db/store.js';
import type { DiscoverDetail, PlanDetail } from '../types.js';
import { runPlan } from './plan.js';

function fakeCtx(rootAllowed: (k: string) => boolean = () => true): JobContext {
  return { log() {}, progress() {}, selectedRoots: () => null, rootAllowed };
}

function movieRow(key: string, file: string, over: Partial<DiscoverDetail> = {}): { itemKey: string; detail: DiscoverDetail } {
  return {
    itemKey: key,
    detail: {
      name: 'A Movie (2016)',
      kind: 'movie',
      file,
      partId: 1,
      partSize: 5_000_000_000,
      mediaCount: 1,
      partCount: 1,
      partIndex: 0,
      rootPath: '/volume1/Share/Movies',
      movie: { ratingKey: 'm1', title: 'A Movie', year: 2016, tmdbId: 555 },
      ...over,
    },
  };
}

function planOf(key: string): PlanDetail {
  const row = getWorkItem('plex-rename-plan', key);
  assert.ok(row, `expected a plan row for ${key}`);
  return JSON.parse(row!.detail!) as PlanDetail;
}

test('runPlan records rename / already-canonical / skip decisions with from→to detail', async () => {
  const rows = [
    movieRow('m1::part1', '/volume1/Share/Movies/A.Movie.2016.mkv'),
    movieRow('m2::part2', '/volume1/Share/Movies/A Movie (2016) {tmdb-556}/A Movie (2016) {tmdb-556}.mkv', {
      movie: { ratingKey: 'm2', title: 'A Movie', year: 2016, tmdbId: 556 },
      partId: 2,
    }),
    movieRow('m3::part3', '/volume1/Share/Movies/NoIds.mkv', {
      movie: { ratingKey: 'm3', title: 'No Ids', year: 2001 },
      partId: 3,
    }),
  ];
  await runPlan(fakeCtx(), { readDiscoverRows: () => rows });

  const rename = planOf('m1::part1');
  assert.equal(rename.decision, 'rename');
  assert.equal(rename.from, '/volume1/Share/Movies/A.Movie.2016.mkv');
  assert.equal(rename.to, '/volume1/Share/Movies/A Movie (2016) {tmdb-555}/A Movie (2016) {tmdb-555}.mkv');
  assert.equal(rename.rootPath, '/volume1/Share/Movies');
  assert.ok(rename.ops?.some((o) => o.op === 'move'), 'engine ops carried in the detail');

  assert.equal(planOf('m2::part2').decision, 'already-canonical');

  const skip = planOf('m3::part3');
  assert.equal(skip.decision, 'skip');
  assert.equal(skip.reason, 'missing-id');
});

test('runPlan consolidates a split show to its majority-bytes home share', async () => {
  const show = { ratingKey: 's9', title: 'A Split Show', year: 2017, tvdbId: 999 };
  const epRow = (key: string, root: string, season: number, episode: number, bytes: number) => ({
    itemKey: key,
    detail: {
      name: `A Split Show — s0${season}e0${episode}`,
      kind: 'episode' as const,
      file: `${root}/Rel S${season}/ep${episode}.mkv`,
      partId: Number(key.split('part')[1]),
      partSize: bytes,
      mediaCount: 1,
      partCount: 1,
      partIndex: 0,
      rootPath: root,
      show,
      episodes: [{ ratingKey: `${key}-ep`, season, episode, title: `Ep ${episode}` }],
    } as DiscoverDetail,
  });
  const V1 = '/volume1/Share/TV';
  const V2 = '/volume2/Share2/TV';
  // Two big episodes on V1, one small on V2 → V1 is home; the V2 episode crosses.
  const rows = [
    epRow('s9a::part901', V1, 2, 1, 5_000_000_000),
    epRow('s9b::part902', V1, 2, 2, 5_000_000_000),
    epRow('s9c::part903', V2, 1, 1, 1_000_000_000),
  ];
  await runPlan(fakeCtx(), { readDiscoverRows: () => rows });

  const homeDir = `${V1}/A Split Show (2017) {tvdb-999}`;
  assert.ok(planOf('s9a::part901').to!.startsWith(homeDir), 'V1 episode stays under the home root');
  const cross = planOf('s9c::part903');
  assert.ok(cross.to!.startsWith(homeDir), 'the V2 episode plans a CROSS-SHARE move into the same single show folder');
  assert.equal(cross.rootPath, V2, 'rootPath stays the file\'s own root');
  assert.equal(cross.targetRootPath, V1, 'targetRootPath is the home root — what the plan→verify gate asserts against');
});

test('runPlan downgrades duplicate targets to collisions and recomputes on every run', async () => {
  // Two different movies computing the SAME canonical target.
  const dup = [
    movieRow('d1::part1', '/volume1/Share/Movies/CopyA/m.mkv', { partId: 1 }),
    movieRow('d2::part2', '/volume1/Share/Movies/CopyB/m.mkv', {
      movie: { ratingKey: 'm1b', title: 'A Movie', year: 2016, tmdbId: 555 },
      partId: 2,
    }),
  ];
  await runPlan(fakeCtx(), { readDiscoverRows: () => dup });
  assert.equal(planOf('d1::part1').reason, 'target-collision');
  assert.equal(planOf('d2::part2').reason, 'target-collision');

  // Next run one of them is gone — the survivor's decision RECOMPUTES to rename.
  await runPlan(fakeCtx(), { readDiscoverRows: () => [dup[0]] });
  assert.equal(planOf('d1::part1').decision, 'rename', 'plans are derived state, recomputed each run');
});

// ── Identity checks ──

const OFFICE = { ratingKey: 'off', title: 'The Office (US)', year: 2005, tvdbId: 73244, tmdbId: 2316 };
const TV = '/volume1/Share/TV';
const S6 = [[4, 'Niagara', 45], [5, 'Mafia', 23], [6, 'The Lover', 23]] as const;

function officeRow(key: string, name: string, episodes: [number, string][], minutes: number, bytes: number, over: Partial<DiscoverDetail> = {}) {
  return {
    itemKey: key,
    detail: {
      name: `The Office (US) — ${key}`,
      kind: 'episode',
      file: `${TV}/The Office Rel/${name}`,
      partId: 1,
      partSize: bytes,
      mediaCount: 1,
      partCount: 1,
      partIndex: 0,
      rootPath: TV,
      show: OFFICE,
      episodes: episodes.map(([episode, title]) => ({ ratingKey: `${key}-${episode}`, season: 6, episode, title, matched: true })),
      durationMs: minutes * 60_000,
      ...over,
    } as DiscoverDetail,
  };
}

function harness() {
  const seasons: string[] = [];
  return {
    seasons,
    opts: {
      readMoves: () => [] as { from: string; to: string; bytes: number }[],
      readOrderings: async () => new Map<string, { value: string; offers: [] }>(),
      fetchSeason: async (id: number, season: number) => {
        seasons.push(`${id}/${season}`);
        return S6.map(([episode, title, minutes]) => ({ season, episode, title, minutes }));
      },
    },
  };
}

const SHIFTED = () => [
  officeRow('o4::part4', 'The Office - S06E04-E05 - Niagara (1080p).mkv', [[4, 'Niagara'], [5, 'Mafia']], 43, 1004),
  officeRow('o6::part6', 'The Office - S06E06 - Mafia (1080p).mkv', [[6, 'The Lover']], 22, 1006),
];

test('runPlan holds a shifted season instead of renaming it', async () => {
  const h = harness();
  await runPlan(fakeCtx(), { readDiscoverRows: SHIFTED, ...h.opts });
  assert.equal(planOf('o4::part4').reason, 'episode-count');
  assert.equal(planOf('o6::part6').reason, 'wrong-episode');
  assert.equal(planOf('o6::part6').to, undefined, 'a held file carries no target, so verify and apply never see it');
});

test('runPlan judges a renamed neighbour by its ORIGINAL name, which its current name hides', async () => {
  const dir = `${TV}/The Office (US) (2005) {tvdb-73244}/Season 06`;
  // e06 was renamed long ago from Plex's wrong title; only e05's new download is waiting.
  const renamed = officeRow('n6::part6', 'x', [[6, 'The Lover']], 22, 2006, { file: `${dir}/The Office (US) (2005) - s06e06 - The Lover.mkv` });
  const waiting = officeRow('n5::part5', 'office.s06e05.1080p.mkv', [[5, 'Mafia']], 22, 2005);
  const h = harness();
  await runPlan(fakeCtx(), { readDiscoverRows: () => [renamed, waiting], ...h.opts });
  assert.equal(planOf('n5::part5').decision, 'rename', 'without the record there is nothing to contradict Plex');

  h.opts.readMoves = () => [{ from: `${TV}/rel/The Office - S06E06 - Mafia.mkv`, to: renamed.detail.file, bytes: 2006 }];
  await runPlan(fakeCtx(), { readDiscoverRows: () => [renamed, waiting], ...h.opts });
  assert.equal(planOf('n5::part5').reason, 'season-on-hold');
  assert.equal(planOf('n6::part6').decision, 'already-canonical', 'a file that is not about to move is not reported');
});

test('runPlan fails closed when TMDB cannot be read, without failing the run', async () => {
  const h = harness();
  h.opts.fetchSeason = async () => {
    throw new Error('TMDB HTTP 503 for /tv/2316/season/6');
  };
  await runPlan(fakeCtx(), { readDiscoverRows: () => [officeRow('t5::part5', 'The Office - S06E05 - Mafia.mkv', [[5, 'Mafia']], 22, 3005)], ...h.opts });
  assert.equal(planOf('t5::part5').reason, 'catalogue-unavailable');
});

test('runPlan asks TMDB only about seasons with a rename waiting, and leaves healthy files alone', async () => {
  const h = harness();
  const movie = movieRow('idm::part1', '/volume1/Share/Movies/X.mkv');
  await runPlan(fakeCtx(), { readDiscoverRows: () => [movie], ...h.opts });
  assert.deepEqual(h.seasons, [], 'films are never looked up');
  await runPlan(fakeCtx(), { readDiscoverRows: () => [officeRow('g5::part5', 'The Office - S06E05 - Mafia.mkv', [[5, 'Mafia']], 22, 4005)], ...h.opts });
  assert.deepEqual(h.seasons, ['2316/6']);
  assert.equal(planOf('g5::part5').decision, 'rename');
});

test('a limited run still checks against the whole show', async () => {
  const h = harness();
  await runPlan(fakeCtx((k) => k === 'L4::part4'), {
    readDiscoverRows: () => [
      officeRow('L4::part4', 'office.s06e04.1080p.mkv', [[4, 'Niagara']], 43, 5004),
      officeRow('L6::part6', 'The Office - S06E06 - Mafia.mkv', [[6, 'The Lover']], 22, 5006),
    ],
    ...h.opts,
  });
  assert.equal(planOf('L4::part4').reason, 'season-on-hold', 'the neighbour outside the limit gives the season away');
});

test('a show already filed under a doubled year keeps it, a new show does not get one', async () => {
  const show = (ratingKey: string, title: string, year: number) => ({ ratingKey, title, year, tvdbId: 1, tmdbId: undefined });
  const h = harness();
  const ep = (key: string, file: string, s: ReturnType<typeof show>, episode: number) =>
    officeRow(key, 'x', [[episode, 'Pilot']], 22, 100 + episode, { file, show: s, episodes: [{ ratingKey: key, season: 1, episode, title: 'Pilot' }] });
  const archer = show('arch', 'Archer (2009)', 2009);
  await runPlan(fakeCtx(), {
    readDiscoverRows: () => [
      ep('y1::part1', `${TV}/Archer (2009) (2009) {tvdb-1}/Season 01/Archer (2009) (2009) - s01e01 - Pilot.mkv`, archer, 1),
      ep('y2::part2', `${TV}/rel/archer.s01e02.mkv`, archer, 2),
      ep('y3::part3', `${TV}/rel/newsroom.s01e03.mkv`, show('news', 'The Newsroom (2012)', 2012), 3),
    ],
    ...h.opts,
  });
  assert.equal(planOf('y1::part1').decision, 'already-canonical', 'nothing is renamed only for this');
  assert.match(planOf('y2::part2').to!, /\/Archer \(2009\) \(2009\) \{tvdb-1\}\//, 'next to its other episodes, not in a second folder');
  assert.match(planOf('y3::part3').to!, /\/The Newsroom \(2012\) \{tvdb-1\}\/Season 01\/The Newsroom \(2012\) - s01e03 - Pilot\.mkv$/);
});
