// survey + correct, end to end on a fake Plex, a fake TMDB and an in-memory disk.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AnnouncingContext } from '../../../engine/index.js';
import { announcingContext } from '../../../engine/testing/announce.js';
import { listSuccessWorkItems } from '../../../db/store.js';
import { makeMemFs } from '../../plex-rename/memfs.js';
import type { PlexMetadataItem } from '../../plex-rename/types.js';
import type { SeasonDetail } from '../contracts.js';
import { orderMoves, readRecords, saveRecord } from '../moves.js';
import { runCorrect, type CorrectOverrides } from './correct.js';
import { runSurvey, seasonKey } from './survey.js';

const LIB = '/volume1/Share/TV';
const MAP = [{ plex: '/volume1/Share', local: '/Volumes/Share' }];
const TMDB: Record<number, [string, number]> = { 3: ['The Promotion', 23], 4: ['Niagara', 45], 5: ['Mafia', 23], 6: ['The Lover', 23], 7: ['Koi Pond', 23] };
const DAY = 86_400_000;

let nextShow = 100;
/**
 * A small world: one show whose files live in memory, and a Plex that (like the real one)
 * takes the numbers from the file names and the titles from TMDB.
 */
function world(arrivals: [string, number][] = [['The Office - S06E03 - The Promotion.mkv', 22], ['The Office - S06E04-E05 - Niagara.mkv', 43], ['The Office - S06E06 - Mafia.mkv', 22], ['The Office - S06E07 - The Lover.mkv', 22]]) {
  const show = String(nextShow++);
  const folder = `The Office (2005) {tvdb-${show}}/Season 06`;
  const title = (from: number) => TMDB[from]?.[0] ?? 'Episode';
  const numbers = (name: string) => {
    const m = /[sS]06[eE](\d+)(?:-[eE](\d+))?/.exec(name)!;
    const a = Number(m[1]);
    return Array.from({ length: Number(m[2] ?? a) - a + 1 }, (_, i) => a + i);
  };
  const files = new Map<string, string>(); // local path → content
  const minutes = new Map<number, number>(); // size → minutes
  const moves: { from: string; to: string; bytes: number }[] = [];
  arrivals.forEach(([arrival, min], i) => {
    const size = 10 + i;
    const n = numbers(arrival);
    const now = `The Office (2005) - s06e${String(n[0]).padStart(2, '0')}${n.length > 1 ? `-e${String(n.at(-1)).padStart(2, '0')}` : ''} - ${title(n[0])}.mkv`;
    files.set(`/Volumes/Share/TV/${folder}/${now}`, 'x'.repeat(size));
    minutes.set(size, min);
    moves.push({ from: `${LIB}/rel/${arrival}`, to: `${LIB}/${folder}/${now}`, bytes: size });
  });
  const fs = makeMemFs(Object.fromEntries(files), { caseInsensitive: true });
  const watched = new Set<number>();
  const leaves = async (): Promise<PlexMetadataItem[]> =>
    [...fs.files].filter(([p]) => p.endsWith('.mkv')).flatMap(([p, c]) =>
      numbers(p.slice(p.lastIndexOf('/'))).map((index) => ({
        ratingKey: `${show}-${index}`, guid: `plex://episode/${index}`, title: title(index), type: 'episode', parentIndex: 6, index,
        duration: minutes.get(c.length)! * 60_000, ...(watched.has(index) ? { viewCount: 1 } : {}),
        Media: [{ id: 1, Part: [{ id: c.length, file: p.replace('/Volumes/Share', '/volume1/Share'), size: c.length }] }],
      })),
    );
  const log: string[] = [];
  let saving = true;
  let ownOrder = '';
  let otherOrder = '';
  const ctx: AnnouncingContext = { ...announcingContext(), log: (m) => void log.push(m), announce: (m, record) => { if (!saving) throw new Error('could not save the announcement'); record?.(); pushes.push(m.body); } };
  const dir = mkdtempSync(join(tmpdir(), 'episode-check-'));
  const pushes: string[] = [];
  const names: { from: string; to: string; bytes: number }[] = [];
  const events: string[] = [];
  const rename = fs.rename.bind(fs);
  fs.rename = async (a, b) => { events.push('rename'); await rename(a, b); };
  const key = seasonKey(show, 6);
  return {
    setSaving: (on: boolean) => { saving = on; },
    setOwnOrder: (value: string) => { ownOrder = value; },
    setOtherOrder: (name: string) => { otherOrder = name; },
    fs, log, pushes, names, events, dir, folder, watched, key,
    names6: () => [...fs.files.keys()].map((p) => p.slice(p.lastIndexOf('/') + 1)).sort(),
    survey: () =>
      runSurvey(ctx, {
        plex: {
          fetchSections: async () => [{ key: '4', type: 'movie', title: 'Films' }, { key: '5', type: 'show', title: 'TV', Location: [{ path: LIB }] }],
          fetchSectionItems: async () => [{ ratingKey: show, title: 'The Office', type: 'show', year: 2005, Guid: [{ id: `tvdb://${show}` }, { id: 'tmdb://2316' }] }],
          fetchAllLeaves: leaves,
        },
        fetchSeason: async (_id, season) => Object.entries(TMDB).map(([e, [t, m]]) => ({ season, episode: Number(e), title: t, minutes: m })),
        readMoves: () => [...moves, ...names],
        readCorrections: () => readRecords(join(dir, 'corrections')).map((r) => r.record),
        readOrderings: async () => new Map(ownOrder ? [[show, { value: ownOrder, offers: [] }]] : []),
        fetchOrder: async () => ({ id: 'x', name: 'X', entries: [] }),
        readOrders: () => (otherOrder ? [{ itemKey: show, detail: { order: otherOrder, verdict: 'person' } }] : []),
      }),
    found: () => JSON.parse(listSuccessWorkItems('plex-episode-check-survey').find((r) => r.item_key === key)?.detail ?? 'null') as SeasonDetail | null,
    correct(over: CorrectOverrides = {}) {
      const found = this.found();
      return runCorrect(ctx, {
        fs, enabled: true, readOrders: () => [], maxSeasons: 3, pathMap: MAP, minAgeDays: 7, now: () => new Date(30 * DAY),
        readSeasons: () => (found ? [{ itemKey: key, detail: found }] : []),
        correctionsDir: join(dir, 'corrections'), reportOut: join(dir, 'report.md'),
        recordOriginalName: (r) => { events.push('name saved'); names.push(r); },
        probeHealth: async () => ({ ok: true, ms: 1 }), backup: async () => void events.push('backup'), refresh: async () => void events.push('refresh'),
        leaves, sleep: async () => {}, ...over,
      });
    },
  };
}

const RIGHT = ['The Office (2005) - s06e03 - The Promotion.mkv', 'The Office (2005) - s06e04 - Niagara.mkv', 'The Office (2005) - s06e05 - Mafia.mkv', 'The Office (2005) - s06e06 - The Lover.mkv'];

test('a season one number out is found, corrected, seen in Plex, and then no longer found', async () => {
  const w = world();
  w.fs.files.set(`/Volumes/Share/TV/${w.folder}/The Office (2005) - s06e06 - The Lover.en.srt`, 'subtitles of Mafia');
  await w.survey();
  const d = w.found()!;
  assert.equal(d.verdict, 'correct');
  assert.equal(d.moves.length, 3);

  await w.correct();
  assert.deepEqual(w.names6().filter((n) => n.endsWith('.mkv')), RIGHT);
  assert.equal(w.fs.files.get(`/Volumes/Share/TV/${w.folder}/The Office (2005) - s06e05 - Mafia.en.srt`), 'subtitles of Mafia', 'subtitles go with their own file');
  assert.deepEqual(w.events.slice(0, 5), ['backup', 'name saved', 'name saved', 'name saved', 'rename'], 'everything is on record before the first rename');
  assert.equal(readRecords(join(w.dir, 'corrections'))[0].record.status, 'done');
  assert.ok(w.log.some((l) => l.includes('Plex shows "The Office season 6" with the corrected numbers')));
  assert.equal(w.fs.oplog.some((o) => o.startsWith('unlink') || o.startsWith('copy')), false, 'nothing is copied or deleted');
  assert.match(w.pushes[0], /Corrected: The Office season 6 \(3 files\)/);

  await w.survey();
  assert.equal(w.found(), null, 'the corrected season passes the check');
});

test('the off switch: nothing is touched, and the same news is sent once', async () => {
  const w = world();
  const before = w.names6();
  await w.survey();
  await w.correct({ enabled: false });
  await w.correct({ enabled: false });
  assert.deepEqual(w.names6(), before);
  assert.deepEqual(w.events, []);
  assert.equal(w.pushes.length, 1);
  assert.match(w.pushes[0], /Would be corrected: The Office season 6 \(3 files\)/);
  assert.match(readFileSync(join(w.dir, 'report.md'), 'utf8'), /s06e06 - The Lover\.mkv\n {2}→ The Office \(2005\) - s06e05 - Mafia\.mkv/);
});

test('news that could not be saved is told next time', async () => {
  const w = world();
  await w.survey();
  w.setSaving(false);
  await assert.rejects(() => w.correct({ enabled: false }), /could not save/);
  w.setSaving(true);
  await w.correct({ enabled: false });
  assert.equal(w.pushes.length, 1);
});

test('left for a person: a watched episode, a missing title, a season corrected before', async () => {
  const w = world();
  w.watched.add(6);
  await w.survey();
  assert.equal(w.found()!.verdict, 'person');
  assert.match(w.found()!.problems[0], /watched mark/);
  w.watched.clear();

  const untitled = world([['The Office - S06E04-E05 - Niagara.mkv', 43], ['The Office - S06E06 - Mafia.mkv', 22], ['office.s06e07.1080p.mkv', 22]]);
  await untitled.survey();
  assert.equal(untitled.found()!.verdict, 'person');
  await untitled.correct();
  assert.deepEqual(untitled.events, []);
  assert.match(untitled.pushes[0], /Needs you: The Office season 6/);

  await w.survey();
  await w.correct();
  const { path, record } = readRecords(join(w.dir, 'corrections'))[0];
  const { undoRecord } = await import('../moves.js');
  await undoRecord(w.fs, path, record, () => {});
  await w.survey();
  assert.equal(w.found()!.verdict, 'person');
  assert.match(w.found()!.problems[0], /corrected before/, 'an undone season is not corrected again');
});

test('a show that may belong in another episode order is never renumbered to the usual one', async () => {
  const w = world();
  w.setOtherOrder('DVD Order');
  await w.survey();
  assert.equal(w.found()!.verdict, 'person');
  assert.match(w.found()!.problems[0], /"DVD Order"\) may fit this show better/);
  w.setOtherOrder('');
  w.setOwnOrder('tvdbParts');
  await w.survey();
  assert.notEqual(w.found()?.verdict, 'correct');
});

test('the folder is checked again before the first rename', async () => {
  for (const [change, why] of [
    [(w: ReturnType<typeof world>, p: string) => void w.fs.files.delete(p), /not on disk/],
    [(w: ReturnType<typeof world>, p: string) => void w.fs.files.set(p, 'a different file'), /not the size/],
    [(w: ReturnType<typeof world>, p: string) => void w.fs.files.set(p, w.fs.files.get(p)!.replace('x', '\0')), /parts missing/],
  ] as const) {
    const w = world();
    await w.survey();
    change(w, w.found()!.allFiles[0].path.replace('/volume1', '/Volumes'));
    await w.correct();
    assert.deepEqual(w.events, []);
    assert.ok(w.log.some((l) => why.test(l)), String(why));
  }
  const w = world();
  await w.survey();
  await w.correct({ now: () => new Date(3 * DAY) });
  assert.deepEqual(w.events, [], 'a file that may still be downloading');
  const other = `/Volumes/Share/TV/${w.folder}/The.Office.S06E08.mkv.!qB`;
  w.fs.files.set(other, 'x');
  await w.correct();
  assert.deepEqual(w.events, [], 'another episode is still coming in');
  w.fs.files.delete(other);
  await w.correct({ probeHealth: async () => ({ ok: false, ms: 1, error: 'slow' }) });
  assert.deepEqual(w.events, [], 'Plex not answering');
  await w.correct({ maxSeasons: 0 });
  assert.deepEqual(w.events, [], 'the cap');
});

test('a failed rename puts the season back, fails the run, and may be tried again', async () => {
  const w = world();
  await w.survey();
  const before = w.names6();
  const good = w.fs.rename;
  let n = 0;
  w.fs.rename = async (a, b) => {
    if (++n === 2) throw new Error('EIO');
    await good(a, b);
  };
  await assert.rejects(w.correct(), /could not be corrected/);
  assert.deepEqual(w.names6(), before);
  assert.equal(readRecords(join(w.dir, 'corrections'))[0].record.status, 'rolled-back');

  w.fs.rename = good;
  await w.survey();
  assert.equal(w.found()!.verdict, 'correct');
});

test('a season left half done by a crash is put back before anything else', async () => {
  const w = world();
  await w.survey();
  const before = w.names6();
  const d = w.found()!;
  const local = (p: string) => p.replace('/volume1', '/Volumes');
  const steps = orderMoves(d.moves.map((m) => ({ from: local(m.from), to: local(m.to), bytes: m.bytes })), new Set(w.fs.files.keys()));
  saveRecord(join(w.dir, 'corrections', 'a.json'), { season: d.name, seasonKey: w.key, at: 'x', status: 'started', files: d.moves, steps });
  await w.fs.rename(steps[0].from, steps[0].to);

  await assert.rejects(w.correct({ enabled: false }), /half renamed by a crash/, 'switched off, it only says so');
  await w.correct({ readSeasons: () => [] });
  assert.deepEqual(w.names6(), before);
  assert.equal(readRecords(join(w.dir, 'corrections'))[0].record.status, 'rolled-back');
});

test('an incomplete read is a failed run, not a clean library', async () => {
  const w = world();
  const ctx = announcingContext();
  await w.survey();
  const plex = { fetchSections: async () => [{ key: '5', type: 'show', title: 'TV', Location: [{ path: LIB }] }], fetchSectionItems: async () => [], fetchAllLeaves: async () => [] };
  await assert.rejects(runSurvey(ctx, { plex, readMoves: () => [], readCorrections: () => [], readOrderings: async () => new Map(), readOrders: () => [] }), /no episodes at all/);
  assert.ok(w.found(), 'and the earlier findings are kept');
});
