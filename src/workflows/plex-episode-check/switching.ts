/**
 * Give one show another episode order in Plex, and be able to take it back.
 *
 * The setting itself is one request. The care is in what Plex does next: it matches the show's episodes
 * again, and a season that had no match before loses its poster, even a locked one (seen on Inside Job,
 * 2026-12-22). So the posters are saved first and put back afterwards. If Plex does not end up showing
 * exactly the titles the order promises, the old order goes back.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { plexGet, plexGetBinary, plexPostBinary, plexPut } from '../../core/plex-client.js';
import { lockPosterByKey } from '../../core/plex-posters.js';
import { callService } from '../../core/services.js';
import { fetchShowOrderings, type EpisodeOrder } from '../plex-rename/catalogue.js';
import { isGenericTitle, normaliseTitle, titleSimilarity } from '../plex-rename/identity.js';
import { fetchAllLeaves } from '../plex-rename/lib.js';
import { pathKey } from '../plex-rename/naming.js';
import type { PlexMetadataItem } from '../plex-rename/types.js';

type Log = (message: string, level?: 'info' | 'warn' | 'error') => void;

export interface Poster {
  body: Buffer;
  contentType: string;
}

/** Everything a switch does to Plex, so a test can stand in for it. */
export interface OrderPlex {
  ordering(showKey: string): Promise<string>;
  /** The show's own metadata language, or undefined when it follows the library. */
  language(showKey: string): Promise<string | undefined>;
  setOrdering(showKey: string, value: string): Promise<void>;
  refresh(showKey: string): Promise<void>;
  leaves(showKey: string): Promise<PlexMetadataItem[]>;
  /** The show and its seasons. `season` is null for the show itself. */
  artwork(showKey: string): Promise<{ ratingKey: string; season: number | null; thumb?: string; locked: boolean }[]>;
  poster(thumb: string): Promise<Poster>;
  putPoster(ratingKey: string, poster: Poster): Promise<void>;
  lock(ratingKey: string): Promise<void>;
}

/** What each file should be called afterwards. */
export interface Expected {
  path: string;
  episodes: { season: number; episode: number; title: string }[];
}

export interface OrderRecord {
  show: string;
  showKey: string;
  at: string;
  /** started: a crash can leave this behind. rolled-back: it did not work and was put back. undone: the owner took it back. */
  status: 'started' | 'done' | 'rolled-back' | 'undone';
  before: string;
  after: string;
  orderName: string;
  posters: { season: number | null; file: string; sha1: string; contentType: string; locked: boolean }[];
}

const RECORD = 'record.json';
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex');
const nameOf = (season: number | null) => (season === null ? 'the show' : `season ${season}`);

/** Written whole, flushed to disk, then renamed into place: never half a record. */
export function saveOrderRecord(dir: string, record: OrderRecord): void {
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `${RECORD}.tmp`);
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, join(dir, RECORD));
}

export function readOrderRecords(ordersDir: string): { dir: string; record: OrderRecord }[] {
  if (!existsSync(ordersDir)) return [];
  return readdirSync(ordersDir)
    .sort()
    .map((d) => join(ordersDir, d))
    .filter((d) => existsSync(join(d, RECORD)))
    .map((dir) => ({ dir, record: JSON.parse(readFileSync(join(dir, RECORD), 'utf8')) as OrderRecord }));
}

export function orderRecordDir(ordersDir: string, show: string, at: Date): string {
  const slug = show.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'show';
  return join(ordersDir, `${at.toISOString().replace(/[:.]/g, '-')}-${slug}`);
}

/** What an order makes of the files Plex lists: the title for each, and the files the order has no number for. */
export function expectedFiles(leaves: PlexMetadataItem[], order: EpisodeOrder): { expected: Expected[]; left: string[] } {
  const titles = new Map(order.entries.map((e) => [`${e.season}x${e.episode}`, e.title]));
  const files = new Map<string, Expected>();
  for (const l of leaves) {
    for (const p of (l.Media ?? []).flatMap((m) => m.Part ?? [])) {
      if (!p.file) continue;
      const x = files.get(p.file) ?? { path: p.file, episodes: [] };
      x.episodes.push({ season: l.parentIndex ?? -1, episode: l.index ?? -1, title: titles.get(`${l.parentIndex}x${l.index}`) ?? '' });
      files.set(p.file, x);
    }
  }
  const known = (x: Expected) => x.episodes.every((e) => titles.has(`${e.season}x${e.episode}`));
  return { expected: [...files.values()].filter(known), left: [...files.values()].filter((x) => !known(x)).map((x) => x.path.slice(x.path.lastIndexOf('/') + 1)) };
}

/** Every file where it was, under the same numbers, matched, and with the title the order gives it. Null when it all holds. */
export function notAsExpected(expected: Expected[], leaves: PlexMetadataItem[]): string | null {
  const shown = new Map<string, PlexMetadataItem[]>();
  for (const e of leaves) for (const p of (e.Media ?? []).flatMap((m) => m.Part ?? [])) if (p.file) shown.set(pathKey(p.file), [...(shown.get(pathKey(p.file)) ?? []), e]);
  for (const x of expected) {
    const file = x.path.slice(x.path.lastIndexOf('/') + 1);
    const got = shown.get(pathKey(x.path)) ?? [];
    if (got.length === 0) return `Plex does not list ${file}`;
    for (const want of x.episodes) {
      const e = got.find((g) => g.parentIndex === want.season && g.index === want.episode);
      if (!e) return `Plex does not have ${file} as s${want.season}e${want.episode}`;
      if (e.guid?.startsWith('local://')) return `Plex has no match for ${file} yet`;
      if (want.title && !isGenericTitle(want.title) && titleSimilarity(normaliseTitle(e.title ?? ''), normaliseTitle(want.title)) < 0.85) return `Plex calls ${file} "${e.title}", not "${want.title}"`;
    }
  }
  return null;
}

/** Save every poster of the show next to the record, before anything changes. */
export async function savePosters(plex: OrderPlex, showKey: string, dir: string): Promise<OrderRecord['posters']> {
  mkdirSync(dir, { recursive: true });
  const saved: OrderRecord['posters'] = [];
  for (const a of await plex.artwork(showKey)) {
    if (!a.thumb) continue;
    const p = await plex.poster(a.thumb);
    const file = `${a.season === null ? 'show' : `season-${a.season}`}.${p.contentType.includes('png') ? 'png' : 'jpg'}`;
    writeFileSync(join(dir, file), p.body);
    saved.push({ season: a.season, file, sha1: sha1(p.body), contentType: p.contentType, locked: a.locked });
  }
  return saved;
}

/** Put back every poster that is not the saved one any more. Returns what it put back. */
export async function restorePosters(plex: OrderPlex, record: OrderRecord, dir: string): Promise<string[]> {
  const back: string[] = [];
  const now = await plex.artwork(record.showKey);
  for (const p of record.posters) {
    const a = now.find((x) => x.season === p.season);
    if (!a) continue;
    if (a.thumb && sha1((await plex.poster(a.thumb)).body) === p.sha1) continue;
    await plex.putPoster(a.ratingKey, { body: readFileSync(join(dir, p.file)), contentType: p.contentType });
    if (p.locked) await plex.lock(a.ratingKey);
    back.push(nameOf(p.season));
  }
  return back;
}

/** Plex can replace a poster a little after it has the titles, so look until two looks in a row find nothing to do. */
async function settlePosters(plex: OrderPlex, record: OrderRecord, dir: string, sleep: (ms: number) => Promise<void>, pollMs: number, log: Log): Promise<void> {
  let quiet = 0;
  for (let i = 0; i < 8 && quiet < 2; i++) {
    const back = await restorePosters(plex, record, dir);
    if (back.length > 0) log(`  Put back the poster of ${back.join(', ')}.`);
    quiet = back.length > 0 ? 0 : quiet + 1;
    if (quiet < 2) await sleep(pollMs);
  }
  if (quiet < 2) throw new Error(`the posters of "${record.show}" keep changing. The saved ones are in ${dir}`);
}

export interface SwitchTiming {
  timeoutMs: number;
  pollMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Set the old order again and put the posters back. */
export async function putOrderBack(plex: OrderPlex, dir: string, record: OrderRecord, status: 'rolled-back' | 'undone', timing: SwitchTiming, log: Log): Promise<void> {
  const now = await plex.ordering(record.showKey);
  if (now !== record.after && now !== record.before) throw new Error(`"${record.show}" has another episode order by now ("${now}"), set by somebody else. Nothing was changed`);
  if (now !== record.before) {
    await plex.setOrdering(record.showKey, record.before);
    if ((await plex.ordering(record.showKey)) !== record.before) throw new Error(`Plex did not take the old episode order of "${record.show}" back`);
    await plex.refresh(record.showKey);
    await (timing.sleep ?? realSleep)(timing.pollMs * 3);
  }
  await settlePosters(plex, record, dir, timing.sleep ?? realSleep, timing.pollMs, log);
  saveOrderRecord(dir, { ...record, status });
  log(`"${record.show}" is back on its old episode order.`);
}

/**
 * Switch one show. Returns null when Plex shows every title, or why it was put back.
 * Throws only when it could not be put back.
 */
export async function switchOrder(
  plex: OrderPlex,
  dir: string,
  show: { name: string; key: string; before: string; after: string; orderName: string; expected: Expected[] },
  at: Date,
  timing: SwitchTiming,
  log: Log,
): Promise<string | null> {
  const sleep = timing.sleep ?? realSleep;
  const posters = await savePosters(plex, show.key, dir);
  const record: OrderRecord = { show: show.name, showKey: show.key, at: at.toISOString(), status: 'started', before: show.before, after: show.after, orderName: show.orderName, posters };
  saveOrderRecord(dir, record);
  log(`  Saved ${posters.length} poster(s) and the old setting in ${dir}`);
  let why: string | null;
  try {
    await plex.setOrdering(show.key, show.after);
    if ((await plex.ordering(show.key)) !== show.after) throw new Error('Plex did not keep the new setting');
    await plex.refresh(show.key);
    why = 'Plex was not asked yet';
    for (let waited = 0; why !== null && waited < timing.timeoutMs; waited += timing.pollMs) {
      await sleep(timing.pollMs);
      why = notAsExpected(show.expected, await plex.leaves(show.key));
    }
    if (why === null) {
      log(`  Plex shows all ${show.expected.length} file(s) with the right titles.`);
      await settlePosters(plex, record, dir, sleep, timing.pollMs, log);
    }
  } catch (err) {
    why = err instanceof Error ? err.message : String(err);
  }
  if (why !== null) {
    log(`  ✗ ${why}. Putting the old order back.`, 'warn');
    await putOrderBack(plex, dir, record, 'rolled-back', timing, log);
    return why;
  }
  saveOrderRecord(dir, { ...record, status: 'done' });
  return null;
}

// ── The real Plex ──────────────────────────────────────────────────────────────

interface Entry {
  ratingKey?: string;
  index?: number;
  type?: string;
  thumb?: string;
  Field?: { name?: string; locked?: boolean }[];
}
interface Candidate {
  ratingKey?: string;
  selected?: boolean;
}
const list = async <T>(path: string): Promise<T[]> => (await callService('plex', () => plexGet<{ MediaContainer?: { Metadata?: T[] } }>(path)))?.MediaContainer?.Metadata ?? [];
const mustBeId = (key: string) => {
  if (!/^\d+$/.test(key)) throw new Error(`not a Plex item: "${key}"`);
  return key;
};

export const liveOrderPlex: OrderPlex = {
  async ordering(showKey) {
    const o = (await fetchShowOrderings([mustBeId(showKey)])).get(showKey);
    if (!o) throw new Error(`Plex did not say how show ${showKey} is ordered`);
    return o.value;
  },
  language: async (showKey) => (await fetchShowOrderings([mustBeId(showKey)])).get(showKey)?.language,
  setOrdering: (showKey, value) => callService('plex', () => plexPut(`/library/metadata/${mustBeId(showKey)}/prefs`, { showOrdering: value })),
  refresh: (showKey) => callService('plex', () => plexPut(`/library/metadata/${mustBeId(showKey)}/refresh`)),
  leaves: (showKey) => fetchAllLeaves(mustBeId(showKey)),
  async artwork(showKey) {
    const seasons = (await list<Entry>(`/library/metadata/${mustBeId(showKey)}/children`)).map((s) => s.ratingKey).filter((k): k is string => !!k && /^\d+$/.test(k));
    // Locks are missing from a listing, so ask for the items themselves.
    return (await list<Entry>(`/library/metadata/${[showKey, ...seasons].join(',')}`)).map((e) => ({
      ratingKey: String(e.ratingKey),
      season: e.type === 'season' ? (e.index ?? -1) : null,
      thumb: e.thumb,
      locked: (e.Field ?? []).some((f) => f.name === 'thumb' && f.locked === true),
    }));
  },
  async poster(thumb) {
    const p = await callService('plex', () => plexGetBinary(thumb));
    return { body: p.buffer, contentType: p.contentType };
  },
  async putPoster(ratingKey, poster) {
    const hash = sha1(poster.body);
    const find = async () => (await list<Candidate>(`/library/metadata/${mustBeId(ratingKey)}/posters`)).find((p) => p.ratingKey?.startsWith('upload://') && p.ratingKey.endsWith(`/${hash}`));
    if (!(await find())) await callService('plex', () => plexPostBinary(`/library/metadata/${ratingKey}/posters`, poster.body, poster.contentType));
    const uploaded = await find();
    if (!uploaded) throw new Error(`the poster uploaded to item ${ratingKey} did not appear in Plex`);
    if (!uploaded.selected) await callService('plex', () => plexPut(`/library/metadata/${ratingKey}/poster`, { url: uploaded.ratingKey! }));
  },
  async lock(ratingKey) {
    await lockPosterByKey(ratingKey);
  },
};
