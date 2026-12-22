// The order stage, end to end on a fake Plex that behaves as the real one did on Inside Job (2026-12-22): after
// the switch it needs a moment to find the titles, and it drops the poster of a season that had no match before.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listSuccessWorkItems } from '../../../db/store.js';
import type { Announcement } from '../../../engine/index.js';
import { announcingContext } from '../../../engine/testing/announce.js';
import type { EpisodeOrder, OrderFetcher } from '../../plex-rename/catalogue.js';
import type { PlexMetadataItem } from '../../plex-rename/types.js';
import type { OrderDetail, SeasonDetail } from '../contracts.js';
import { expectedFiles, notAsExpected, putOrderBack, readOrderRecords, saveOrderRecord, type OrderPlex } from '../switching.js';
import { runCorrect } from './correct.js';
import { runOrder, type OrderOverrides } from './order.js';
import { runSurvey } from './survey.js';

const LIB = '/volume1/Share/TV';
const AFTER = 'tmdbGroup-p';
const USUAL = ['Unpresidented', 'Clone Gunman', 'How Reagan Got Her Grove Back', 'Whoas-Feratu'];
const PARTS: EpisodeOrder = {
  id: 'p', name: 'Parts',
  entries: [[1, 1, 0], [1, 2, 1], [2, 1, 2], [2, 2, 3]].map(([season, episode, n]) => ({ season, episode, title: USUAL[n], minutes: 28, aired: `1x${n + 1}` })),
};
let next = 9000;

// The same show set to Japanese in Plex: the files and the rule are English, what Plex shows is not.
const JAPANESE = ['大統領にあらず', '分身', '取り戻せ', '吸血鬼'];
const inJapanese: EpisodeOrder = { ...PARTS, entries: PARTS.entries.map((e, n) => ({ ...e, title: JAPANESE[n] })) };

function world(titles = USUAL, language?: string) {
  const shown = language ? inJapanese : PARTS;
  const show = String(next++);
  const dir = mkdtempSync(join(tmpdir(), 'episode-order-'));
  const say: string[] = [];
  const state = { value: '', polls: 0, slow: 2, works: true, late: false };
  const posters = new Map([[show, 'show art'], [`${show}1`, 'my season 1'], [`${show}2`, 'my season 2']]);
  const locked = new Set<string>();
  const files = PARTS.entries.map((e, n) => ({ ...e, title: titles[n], path: `${LIB}/Inside Job (2021) {tvdb-1}/Season 0${e.season}/Inside Job (2021) - s0${e.season}e0${e.episode}.mkv`, bytes: 100 + n }));
  const leaves = async (): Promise<PlexMetadataItem[]> => {
    if (state.value === AFTER) state.polls++;
    const good = state.value === AFTER && state.works && state.polls > state.slow;
    if (good && state.polls === state.slow + 1 && !state.late) posters.set(`${show}2`, 'plain show art');
    return files.map((f, n) => {
      const known = f.season === 1 || good;
      return {
        ratingKey: `${show}-${n}`, guid: known ? `plex://episode/${n}` : `local://${n}`, title: known ? shown.entries[n].title : `Episode ${f.episode}`, type: 'episode',
        parentIndex: f.season, index: f.episode, duration: 28 * 60_000, Media: [{ id: 1, Part: [{ id: f.bytes, file: f.path, size: f.bytes }] }],
      };
    });
  };
  const order: OrderPlex = {
    ordering: async () => state.value,
    language: async () => language,
    setOrdering: async (_k, v) => { say.push(`set "${v}"`); state.value = v; state.polls = 0; if (v === '') posters.set(`${show}2`, 'plain show art'); },
    refresh: async () => void say.push('refresh'),
    leaves,
    artwork: async () => {
      if (state.late && state.polls > state.slow) { state.late = false; const now = [...posters.keys()]; queueMicrotask(() => posters.set(now[2], 'plain show art')); }
      return [...posters.keys()].map((k) => ({ ratingKey: k, season: k === show ? null : Number(k.slice(-1)), thumb: k, locked: true }));
    },
    poster: async (thumb) => ({ body: Buffer.from(posters.get(thumb)!), contentType: 'image/jpeg' }),
    putPoster: async (k, p) => { say.push(`poster ${k.slice(-1)}`); posters.set(k, p.body.toString()); },
    lock: async (k) => void locked.add(k),
  };
  const plex = {
    fetchSections: async () => [{ key: '5', type: 'show', title: 'TV', Location: [{ path: LIB }] }],
    fetchSectionItems: async () => [{ ratingKey: show, title: 'Inside Job', type: 'show', year: 2021, Guid: [{ id: 'tvdb://1' }, { id: 'tmdb://2' }] }],
    fetchAllLeaves: leaves,
  };
  const sent: Announcement[] = [];
  const log: string[] = [];
  const ctx = { ...announcingContext(sent), log: (m: string) => void log.push(m) };
  const common = {
    plex,
    fetchSeason: async (_id: number, season: number) => (season === 1 ? USUAL.map((title, i) => ({ season, episode: i + 1, title, minutes: 28 })) : []),
    fetchOrder: (async (_id, lang) => (lang === 'ja-JP' ? inJapanese : PARTS)) satisfies OrderFetcher,
    readOrderings: async () => new Map([[show, { value: state.value, offers: [{ value: AFTER, name: 'Parts' }], language }]]),
    readMoves: () => files.map((f) => ({ from: `${LIB}/rel/Inside Job - S0${f.season}E0${f.episode} - ${f.title} (1080p).mkv`, to: f.path, bytes: f.bytes })),
  };
  const row = <T>(job: string, key: string) => JSON.parse(listSuccessWorkItems(job).find((r) => r.item_key === key)?.detail ?? 'null') as T | null;
  return {
    show, dir, state, posters, locked, say, log, sent, order,
    run: (over: OrderOverrides = {}) => runOrder(ctx, { ...common, order, ordersDir: dir, enabled: true, maxShows: 5, probeHealth: async () => ({ ok: true, ms: 1 }), timing: { timeoutMs: 50, pollMs: 10, sleep: async () => {} }, ...over }),
    survey: () => runSurvey(ctx, { ...common, readCorrections: () => [], readOrders: () => { const d = row<OrderDetail>('plex-episode-check-order', show); return d ? [{ itemKey: show, detail: d }] : []; } }),
    tell: () => runCorrect(ctx, { enabled: false, readSeasons: () => [], readOrders: () => [{ itemKey: show, detail: row<OrderDetail>('plex-episode-check-order', show) }], correctionsDir: join(dir, 'corrections'), reportOut: join(dir, 'report.md') }),
    found: () => row<OrderDetail>('plex-episode-check-order', show),
    season: (n: number) => row<SeasonDetail>('plex-episode-check-survey', `${show}::s0${n}`),
    records: () => readOrderRecords(dir).map((r) => r.record.status),
  };
}

test('a certain show is switched, its dropped poster comes back locked, and the owner hears it once', async () => {
  const w = world();
  await w.run();
  assert.equal(w.found()!.verdict, 'switched');
  assert.equal(w.state.value, AFTER);
  assert.deepEqual(w.say, [`set "${AFTER}"`, 'refresh', 'poster 2']);
  assert.deepEqual([...w.posters.values()], ['show art', 'my season 1', 'my season 2']);
  assert.ok(w.locked.has(`${w.show}2`));
  assert.deepEqual(w.records(), ['done']);
  await w.tell();
  await w.tell();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].body, /Now on the right episode order: Inside Job \(2 episodes\)/);
  // Next week: it has an order of its own, so it is left alone and stays on record.
  w.say.length = 0;
  await w.run();
  assert.deepEqual(w.say, []);
  assert.equal(w.found()!.verdict, 'switched');
  await w.survey();
  assert.equal(w.season(2), null, 'compared with its own order, the show has nothing wrong');
});

test('a show set to another language is judged by English titles and checked in its own', async () => {
  // Dandadan, 2026-12-22: Plex had every title, in Japanese, and the switch was put back for want of the English ones.
  const w = world(USUAL, 'ja-JP');
  await w.run();
  assert.equal(w.found()!.verdict, 'switched');
  assert.deepEqual(w.records(), ['done']);
});

test('a poster Plex replaces a little later is put back too', async () => {
  const w = world();
  w.state.late = true;
  await w.run();
  assert.equal(w.posters.get(`${w.show}2`), 'my season 2');
});

test('titles that never come: the old order and the posters go back, and it is not tried again', async () => {
  const w = world();
  w.state.works = false;
  await w.run();
  assert.equal(w.state.value, '');
  assert.equal(w.posters.get(`${w.show}2`), 'my season 2');
  assert.deepEqual(w.records(), ['rolled-back']);
  assert.equal(w.found()!.verdict, 'person');
  assert.match(w.found()!.problems[0], /tried and put back: Plex has no match/);
  w.state.works = true;
  w.say.length = 0;
  await w.run();
  assert.deepEqual(w.say, []);
  assert.match(w.found()!.problems[0], /switched to "Parts" before and put back/);
});

test('switched off, over the cap, or Plex not answering: nothing is changed', async () => {
  for (const over of [{ enabled: false }, { maxShows: 0 }, { probeHealth: async () => ({ ok: false, ms: 1, error: 'slow' }) }] satisfies OrderOverrides[]) {
    const w = world();
    await w.run(over);
    assert.deepEqual(w.say, []);
    assert.equal(w.found()!.verdict, 'ready');
    assert.deepEqual(w.records(), []);
  }
});

test('not certain: nothing is changed, the show is named, and its seasons are not renumbered either', async () => {
  const w = world(['Unpresidented', 'Clone Gunman', 'How Reagan Got Her Grove Back', 'Something Else Entirely']);
  await w.run();
  assert.deepEqual(w.say, []);
  assert.equal(w.found()!.verdict, 'person');
  await w.tell();
  assert.match(w.sent[0].body, /May need another episode order: Inside Job/);
});

test('a crash in the middle is put back at the next run, and undo works on a finished one', async () => {
  const w = world();
  await w.run();
  const { dir, record } = readOrderRecords(w.dir)[0];
  saveOrderRecord(dir, { ...record, status: 'started' });
  w.say.length = 0;
  await w.run({ enabled: false });
  assert.equal(w.say[0], 'set ""');
  assert.equal(w.state.value, '');
  assert.deepEqual(w.records(), ['rolled-back']);

  const u = world();
  await u.run();
  const r = readOrderRecords(u.dir)[0];
  await putOrderBack(u.order, r.dir, r.record, 'undone', { timeoutMs: 1, pollMs: 1, sleep: async () => {} }, () => {});
  assert.equal(u.state.value, '');
  assert.equal(u.posters.get(`${u.show}2`), 'my season 2');
  await u.run();
  assert.match(u.found()!.problems[0], /taken back by hand/);
  u.state.value = 'tmdbGroup-other';
  await assert.rejects(putOrderBack(u.order, r.dir, r.record, 'undone', { timeoutMs: 1, pollMs: 1, sleep: async () => {} }, () => {}), /set by somebody else/);
  assert.ok(existsSync(join(r.dir, 'season-2.jpg')));
});

test('an incomplete read fails the run and keeps what was found before', async () => {
  const w = world();
  await w.run({ enabled: false });
  await assert.rejects(w.run({ enabled: false, fetchOrder: async () => { throw new Error('TMDB HTTP 500'); } }), /could not be read/);
  assert.equal(w.found()!.verdict, 'ready');
});

test('what an order makes of the files, with one it has no number for', () => {
  const leaf = (parentIndex: number, index: number, file: string, title: string, guid = 'plex://e'): PlexMetadataItem => ({ ratingKey: file, type: 'episode', title, guid, parentIndex, index, Media: [{ id: 1, Part: [{ id: 1, file, size: 1 }] }] });
  const { expected, left } = expectedFiles([leaf(2, 1, '/a.mkv', 'Episode 1'), leaf(2, 9, '/b.mkv', 'Episode 9')], PARTS);
  assert.deepEqual(left, ['b.mkv']);
  assert.equal(expected[0].episodes[0].title, USUAL[2]);
  assert.match(notAsExpected(expected, [leaf(2, 1, '/a.mkv', 'Whoas-Feratu')])!, /not "How Reagan/);
  assert.match(notAsExpected(expected, [])!, /does not list a.mkv/);
  assert.equal(notAsExpected(expected, [leaf(2, 1, '/a.mkv', USUAL[2])]), null);
});
