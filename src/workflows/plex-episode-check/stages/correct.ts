import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { plexRefreshSection, triggerButlerBackup } from '../../../core/plex-client.js';
import { callService } from '../../../core/services.js';
import type { AnnouncingContext, JobContext } from '../../../engine/index.js';
import { isWorkItemDone, markWorkItem, recordUsage, usageToday } from '../../../db/store.js';
import { plexRenameConfig } from '../../plex-rename/config.js';
import { holesIn, unfinishedInFolder, unfinishedSign } from '../../plex-rename/downloading.js';
import { fetchAllLeaves, mountHealthy, plexToLocal, probePlexHealth, realWriteFs, shareOf, type PlexHealth, type WriteFsSeam } from '../../plex-rename/lib.js';
import { pathKey, planSidecars, posixBasename, posixDirname, splitExt } from '../../plex-rename/naming.js';
import { appendOriginalName, type MoveRecord } from '../../plex-rename/original-names.js';
import { ledgerSuccessRows } from '../../plex-rename/stages/ledger.js';
import type { PathMapPair, PlexMetadataItem } from '../../plex-rename/types.js';
import { episodeCheckConfig } from '../config.js';
import type { CorrectedDetail, OrderDetail, SeasonDetail } from '../contracts.js';
import { orderMoves, readRecords, recordPath, runMoves, saveRecord, stepsMade, undoRecord, type CorrectionRecord, type FileMove } from '../moves.js';
import { JOB_NAME as ORDER_JOB } from './order.js';
import { JOB_NAME as SURVEY_JOB } from './survey.js';

export const JOB_NAME = 'plex-episode-check-correct';
/** "Have I already told the owner this?": one row per finding, keyed by season and what was found. */
export const TOLD_JOB = 'plex-episode-check-told';
/** plex-rename's meter for the once-a-day Plex database backup, shared so the two don't make two. */
const BUTLER_METER = 'plex-rename-butler-backup';
/** Seasons named per group in the push. The report has all of them. */
const PUSH_NAMES = 8;

export interface CorrectOverrides {
  fs?: WriteFsSeam;
  enabled?: boolean;
  maxSeasons?: number;
  pathMap?: PathMapPair[];
  minAgeDays?: number;
  readSeasons?: () => { itemKey: string; detail: unknown }[];
  /** What the order stage found and did. */
  readOrders?: () => { itemKey: string; detail: unknown }[];
  correctionsDir?: string;
  reportOut?: string;
  recordOriginalName?: (r: MoveRecord & { at: string }) => void;
  probeHealth?: () => Promise<PlexHealth>;
  /** Make a Plex database backup, at most once a day. */
  backup?: () => Promise<void>;
  refresh?: (plexDir: string) => Promise<void>;
  leaves?: (showKey: string) => Promise<PlexMetadataItem[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export async function runCorrect(ctx: AnnouncingContext, opts: CorrectOverrides = {}): Promise<void> {
  const fs = opts.fs ?? realWriteFs;
  const enabled = opts.enabled ?? episodeCheckConfig.correctEnabled;
  const maxSeasons = opts.maxSeasons ?? episodeCheckConfig.maxSeasonsPerRun;
  const pathMap = opts.pathMap ?? plexRenameConfig.pathMap;
  const minAgeMs = (opts.minAgeDays ?? plexRenameConfig.minAgeDays) * 86_400_000;
  const dir = opts.correctionsDir ?? episodeCheckConfig.correctionsDir;
  const now = opts.now ?? (() => new Date());
  const saveName = opts.recordOriginalName ?? ((r: MoveRecord & { at: string }) => appendOriginalName(plexRenameConfig.originalNamesFile, r));
  const refresh = opts.refresh ?? ((d: string) => callService('plex', () => plexRefreshSection(plexRenameConfig.tvSection, d)));
  const probe = opts.probeHealth ?? (() => probePlexHealth(plexRenameConfig.healthProbeTimeoutMs));

  const rows = (opts.readSeasons ?? (() => ledgerSuccessRows(SURVEY_JOB)))().map((r) => ({ key: r.itemKey, d: r.detail as SeasonDetail }));
  const orders = (opts.readOrders ?? (() => ledgerSuccessRows(ORDER_JOB)))().map((r) => ({ key: r.itemKey, d: r.detail as OrderDetail }));
  const ready = rows.filter((r) => r.d.verdict === 'correct');
  ctx.log(enabled ? `Correcting is ON: at most ${maxSeasons} season(s) this run.` : 'REPORT ONLY (PLEX_EPISODE_CORRECT_ENABLED is not 1): no file will be touched.');
  ctx.log(`${ready.length} season(s) can be corrected.`);

  // ── A crash last time: put the half-done season back first ──
  for (const { path, record } of readRecords(dir).filter((r) => r.record.status === 'started')) {
    if (!enabled) throw new Error(`${record.season} was left half renamed by a crash, and correcting is off. Put it back with scripts/plex-episode-check-undo.ts ${path}`);
    for (const share of sharesOf(record.files, pathMap)) {
      if (!(await mountHealthy(share.local, fs))) throw new Error(`${record.season} was left half renamed by a crash, and ${share.local} is not mounted. The next run tries again.`);
    }
    const made = await stepsMade(fs, record.steps);
    ctx.log(`⚠ "${record.season}" was interrupted after ${made ?? '?'} of ${record.steps.length} rename(s). Putting it back.`, 'warn');
    await undoRecord(fs, path, record, (m, l) => ctx.log(m, l), 'rolled-back');
    await refresh(posixDirname(record.files[0].from));
  }

  const corrected: { key: string; d: SeasonDetail; detail: CorrectedDetail }[] = [];
  const postponed: { d: SeasonDetail; why: string }[] = [];
  const failed: string[] = [];
  if (enabled && ready.length > 0) {
    const health = await probe();
    if (!health.ok) {
      ctx.log(`Plex is not answering properly (${health.error}), so nothing is renamed this week.`, 'warn');
      for (const r of ready) postponed.push({ d: r.d, why: 'Plex was not answering' });
    } else {
      let backedUp = false;
      for (const { key, d } of ready) {
        if (corrected.length + failed.length >= maxSeasons) {
          postponed.push({ d, why: `only ${maxSeasons} season(s) are corrected per run` });
          continue;
        }
        const prepared = await prepare(d, fs, pathMap, minAgeMs, now());
        if ('why' in prepared) {
          ctx.log(`⊘ "${d.name}" is left for another time: ${prepared.why}`, 'warn');
          postponed.push({ d, why: prepared.why });
          continue;
        }
        if (!backedUp) {
          await (opts.backup ?? (() => dailyBackup(ctx)))();
          backedUp = true;
        }
        ctx.log(`Correcting "${d.name}": ${d.moves.length} of ${d.files} episode file(s), ${prepared.steps.length} rename(s) in all.`);
        const at = now();
        const path = recordPath(dir, d.name, at);
        const record: CorrectionRecord = { season: d.name, seasonKey: key, at: at.toISOString(), status: 'started', files: d.moves, steps: prepared.steps };
        // Both records BEFORE the first rename: the way back, and the evidence of what each file was called.
        saveRecord(path, record);
        try {
          for (const m of d.moves) saveName({ at: at.toISOString(), ...m });
          await runMoves(fs, prepared.steps, (m, l) => ctx.log(m, l));
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          // Back where it started? Then it may be tried again. If not, the record stays "started" for the next run.
          if ((await stepsMade(fs, prepared.steps, 0)) === 0) saveRecord(path, { ...record, status: 'rolled-back' });
          ctx.log(`✗ "${d.name}": ${why}`, 'error');
          failed.push(d.name);
          continue;
        }
        saveRecord(path, { ...record, status: 'done' });
        const detail: CorrectedDetail = { name: d.name, correctedAt: at.toISOString(), moves: d.moves, record: path, seenInPlex: false };
        markWorkItem(JOB_NAME, `${key}::${at.toISOString()}`, 'success', { detail });
        corrected.push({ key, d, detail });
        try {
          await refresh(d.folder);
        } catch (err) {
          ctx.log(`⚠ Plex did not accept the rescan request (${err instanceof Error ? err.message : err}). Its own next scan will notice.`, 'warn');
        }
      }
    }
  }

  // ── Plex's side: does it show every file under its new number? ──
  if (corrected.length > 0) {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const leaves = opts.leaves ?? fetchAllLeaves;
    const tries = Math.ceil(episodeCheckConfig.confirmTimeoutMs / episodeCheckConfig.confirmPollMs);
    for (let t = 0; t < tries && corrected.some((c) => !c.detail.seenInPlex); t++) {
      await sleep(episodeCheckConfig.confirmPollMs);
      for (const c of corrected.filter((x) => !x.detail.seenInPlex)) {
        const listed = await leaves(c.d.showKey).catch(() => []);
        if (!shownAsExpected(c.d, listed)) continue;
        c.detail.seenInPlex = true;
        markWorkItem(JOB_NAME, `${c.key}::${c.detail.correctedAt}`, 'success', { detail: c.detail });
        ctx.log(`✓ Plex shows "${c.d.name}" with the corrected numbers.`);
      }
    }
    for (const c of corrected.filter((x) => !x.detail.seenInPlex)) ctx.log(`⚠ Plex does not show the corrected numbers of "${c.d.name}" yet. The next check looks again.`, 'warn');
  }

  const people = rows.filter((r) => r.d.verdict === 'person');
  const refreshes = rows.filter((r) => r.d.verdict === 'refresh');
  const reportOut = opts.reportOut ?? episodeCheckConfig.reportOut;
  mkdirSync(dirname(reportOut), { recursive: true });
  writeFileSync(reportOut, report(now(), enabled, corrected, ready.filter((r) => !corrected.some((c) => c.key === r.key)), postponed, people, refreshes, failed, orders.map((o) => o.d)));
  ctx.log(`Report: ${reportOut}`);

  // ── One push, only about what is new ──
  const isNew = (r: { key: string; d: SeasonDetail }) => !isWorkItemDone(TOLD_JOB, toldKey(r.key, r.d), 1);
  const newReady = enabled ? [] : ready.filter(isNew);
  // A show named for its order is not named again season by season. The report has both.
  const named = new Set(orders.filter((o) => o.d.verdict === 'person').map((o) => o.key));
  const newPeople = people.filter((r) => isNew(r) && !named.has(r.d.showKey));
  const newOrders = orders.filter((o) => o.d.verdict !== 'ready' && !isWorkItemDone(TOLD_JOB, toldOrderKey(o.key, o.d), 1));
  const newOrdersOf = (v: OrderDetail['verdict']) => newOrders.filter((o) => o.d.verdict === v);
  const lines = [
    ...group('Now on the right episode order', newOrdersOf('switched').map((o) => `${o.d.name} (${o.d.changed} episodes)`)),
    ...group('Corrected', corrected.map((c) => `${c.d.name} (${c.d.moves.length} files${c.detail.seenInPlex ? '' : ', not in Plex yet'})`)),
    ...group('Would be corrected', newReady.map((r) => `${r.d.name} (${r.d.moves.length} files)`)),
    ...group('Needs you', newPeople.map((r) => r.d.name)),
    ...group('May need another episode order', newOrdersOf('person').map((o) => o.d.name)),
  ];
  if (lines.length > 0) {
    ctx.announce({ title: 'Plex episodes: weekly check', body: `${lines.join('\n')}\nDetails are on the run page.`, tags: 'mag' }, () => {
      for (const r of [...newReady, ...newPeople]) markWorkItem(TOLD_JOB, toldKey(r.key, r.d), 'success', { detail: { name: r.d.name, verdict: r.d.verdict } });
      for (const o of newOrders) markWorkItem(TOLD_JOB, toldOrderKey(o.key, o.d), 'success', { detail: { name: o.d.name, verdict: o.d.verdict } });
    });
  } else {
    ctx.log('Nothing new to tell.');
  }
  ctx.log(`Corrected ${corrected.length} · left for another time ${postponed.length} · failed ${failed.length} · need a person ${people.length} (${newPeople.length} new) · Plex refresh ${refreshes.length}`);
  ctx.progress(100, enabled ? `${corrected.length} season(s) corrected` : `${ready.length} season(s) would be corrected`);
  if (failed.length > 0) throw new Error(`${failed.join(', ')} could not be corrected. See the log above.`);
}

/** Told once per season and finding: new files or another verdict is news, the same list is not. */
const toldKey = (key: string, d: SeasonDetail) => `${key}::${d.verdict}::${d.files}`;

/** The same for a show's order: told once per show, order and finding. */
const toldOrderKey = (key: string, d: OrderDetail) => `${key}::order::${d.value}::${d.verdict}`;

function sharesOf(files: { from: string }[], pathMap: PathMapPair[]): PathMapPair[] {
  return [...new Map(files.flatMap((f) => { const s = shareOf(f.from, pathMap); return s ? [[s.plex, s] as const] : []; })).values()];
}

/** Check the real folder against what the survey saw, and turn the renames into ordered steps on this Mac. */
async function prepare(d: SeasonDetail, fs: WriteFsSeam, pathMap: PathMapPair[], minAgeMs: number, at: Date): Promise<{ steps: FileMove[] } | { why: string }> {
  const share = shareOf(d.folder, pathMap);
  const folder = plexToLocal(d.folder, pathMap);
  if (!share || !folder) return { why: `${d.folder} is not in PLEX_RENAME_PATH_MAP` };
  if (!(await mountHealthy(share.local, fs))) return { why: `${share.local} is not mounted` };
  const rule = { minAgeMs, now: at.getTime() };
  const listing = await fs.readdir(folder);
  if (!listing) return { why: `${folder} is not there` };
  for (const f of d.allFiles) {
    const st = await fs.stat(plexToLocal(f.path, pathMap)!);
    if (!st?.isFile) return { why: `${posixBasename(f.path)} is not on disk` };
    if (st.size !== f.bytes) return { why: `${posixBasename(f.path)} is not the size Plex gives` };
    const sign = unfinishedSign(f.path, st.mtimeMs, rule);
    if (sign) return { why: sign };
  }
  // Also what Plex does not list: a new episode coming in, or subtitles that would move along.
  const unfinished = await unfinishedInFolder(fs, folder, rule);
  if (unfinished) return { why: unfinished };
  const moves: FileMove[] = [];
  for (const m of d.moves) {
    const from = plexToLocal(m.from, pathMap)!;
    const to = plexToLocal(m.to, pathMap)!;
    moves.push({ from, to, bytes: m.bytes });
    const stem = (p: string) => splitExt(posixBasename(p)).stem;
    for (const s of planSidecars(folder, stem(from), folder, stem(to), listing, { moveFixedAssets: false, mediaName: posixBasename(from) }).moves) {
      const st = await fs.stat(s.from);
      if (!st?.isFile) return { why: `${posixBasename(s.from)} disappeared while looking at it` };
      moves.push({ from: s.from, to: s.to, bytes: st.size });
    }
  }
  for (const f of d.allFiles) {
    const holes = await holesIn(fs, plexToLocal(f.path, pathMap)!);
    if (holes) return { why: holes };
  }
  try {
    return { steps: orderMoves(moves, new Set(listing.map((e) => `${folder}/${e.name}`))) };
  } catch (err) {
    return { why: err instanceof Error ? err.message : String(err) };
  }
}

/** Every file of the season listed at its new path, under exactly the numbers it should have. */
export function shownAsExpected(d: SeasonDetail, leaves: PlexMetadataItem[]): boolean {
  const shown = new Map<string, number[]>();
  for (const e of leaves) {
    if (e.parentIndex !== d.season) continue;
    for (const p of (e.Media ?? []).flatMap((m) => m.Part ?? [])) if (p.file) shown.set(pathKey(p.file), [...(shown.get(pathKey(p.file)) ?? []), e.index ?? -1]);
  }
  return d.expect.every((x) => (shown.get(pathKey(x.path)) ?? []).sort((a, b) => a - b).join() === [...x.episodes].sort((a, b) => a - b).join());
}

async function dailyBackup(ctx: JobContext): Promise<void> {
  if (usageToday(BUTLER_METER) > 0) return ctx.log('Plex already made a database backup today.');
  const res = await callService('plex', () => triggerButlerBackup());
  if (res.ok) recordUsage(BUTLER_METER);
  ctx.log(res.ok ? 'Asked Plex for a database backup.' : `⚠ Plex did not make a database backup (${res.error}). The undo record does not depend on it.`, res.ok ? 'info' : 'warn');
}

function group(title: string, names: string[]): string[] {
  if (names.length === 0) return [];
  const more = names.length > PUSH_NAMES ? ` and ${names.length - PUSH_NAMES} more` : '';
  return [`${title}: ${names.slice(0, PUSH_NAMES).join(', ')}${more}`];
}

function report(
  at: Date,
  enabled: boolean,
  corrected: { d: SeasonDetail; detail: CorrectedDetail }[],
  ready: { d: SeasonDetail }[],
  postponed: { d: SeasonDetail; why: string }[],
  people: { d: SeasonDetail }[],
  refreshes: { d: SeasonDetail }[],
  failed: string[],
  orders: OrderDetail[],
): string {
  const list = (d: SeasonDetail) => d.moves.map((m) => `- ${posixBasename(m.from)}\n  → ${posixBasename(m.to)}`).join('\n');
  const section = (title: string, intro: string, parts: string[]) => (parts.length > 0 ? `## ${title} (${parts.length})\n\n${intro}\n\n${parts.join('\n\n')}\n` : '');
  return [
    `# Plex episode check\n\n${at.toISOString().slice(0, 10)}. ${enabled ? 'Correcting is on.' : 'Report only: nothing was renamed.'}${failed.length > 0 ? `\n\n**Failed and put back: ${failed.join(', ')}**` : ''}\n`,
    section('Switched to another episode order', 'Undo one with `npx tsx scripts/plex-episode-order.ts undo "<show>"`.', orders.filter((d) => d.verdict === 'switched').map((d) => `- ${d.name}: "${d.order}", ${d.changed} of ${d.files} file(s) got another title (${d.switchedAt?.slice(0, 10)}). Record: ${d.record}`)),
    section('Can be switched, not done this run', 'Every file fits the order and proves it.', orders.filter((d) => d.verdict === 'ready').map((d) => `- ${d.name}: "${d.order}", ${d.changed} of ${d.files} file(s)`)),
    section('May need another episode order', 'Another order looks better, but it is not certain. If you agree: `npx tsx scripts/plex-episode-order.ts switch "<show>"`.', orders.filter((d) => d.verdict === 'person').map((d) => `### ${d.name}\n\n"${d.order}" would change ${d.changed} of ${d.files} file(s). ${d.example}\n\n${d.problems.map((p) => `- ${p}`).join('\n')}`)),
    section('Corrected', 'Undo one with `npx tsx scripts/plex-episode-check-undo.ts <record>`.', corrected.map(({ d, detail }) => `### ${d.name}\n\nRecord: ${detail.record}\n\n${list(d)}`)),
    section(enabled ? 'Can be corrected, not done this run' : 'Would be corrected', 'Every file in these seasons matches one TMDB episode by title and length.', ready.map(({ d }) => {
      const why = postponed.find((p) => p.d === d)?.why;
      return `### ${d.name}\n\n${d.example}\n${why ? `\nWaiting: ${why}\n` : ''}\n${list(d)}`;
    })),
    section('Needs a person', 'The numbers look wrong, and the right ones are not certain.', people.map(({ d }) => `### ${d.name}\n\n${d.example}\n\n${d.problems.map((p) => `- ${p}`).join('\n')}`)),
    section('Plex shows an old title', "The numbers are right. Refreshing the show's metadata in Plex should fix it.", refreshes.map(({ d }) => `- ${d.name}: ${d.example}`)),
  ].filter(Boolean).join('\n');
}
