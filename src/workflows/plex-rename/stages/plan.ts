import { push } from '../../../core/notifier.js';
import type { JobContext } from '../../../core/types.js';
import { getWorkItem, markWorkItem, pruneSnapshotRows } from '../../../db/store.js';
import { fetchCatalogueSeason, type SeasonFetcher } from '../catalogue.js';
import { plexRenameConfig } from '../config.js';
import { checkShowIdentity, HOLDS_TO_REPORT, type CatalogueEpisode, type Hold, type IdentityFile } from '../identity.js';
import {
  chooseShowHomeRoots,
  decideRename,
  finalizePlan,
  pathKey,
  posixBasename,
  type LibraryRoot,
  type PlanEntry,
  type RenameInput,
} from '../naming.js';
import { originalPathResolver, readOriginalNames, type MoveRecord } from '../original-names.js';
import type { ApplyDetail, DiscoverDetail, PlanDetail } from '../types.js';
import { ledgerSuccessRows } from './ledger.js';

export const JOB_NAME = 'plex-rename-plan';
export const DISCOVER_JOB = 'plex-rename-discover';
export const APPLY_JOB = 'plex-rename-apply';
/** Shows named in one push; the rest are counted. */
const PUSH_SEASONS = 8;

/** Injectable seams for tests. */
export interface PlanOverrides {
  readDiscoverRows?: () => { itemKey: string; detail: unknown }[];
  decide?: typeof decideRename;
  /** Every recorded move, oldest first (the permanent record, then the apply ledger). */
  readMoves?: () => MoveRecord[];
  fetchSeason?: SeasonFetcher;
  push?: typeof push;
}

function recordedMoves(): MoveRecord[] {
  const ledger = ledgerSuccessRows(APPLY_JOB)
    .map((r) => r.detail as ApplyDetail)
    .filter((d) => d?.from && d.to && d.bytes)
    .map((d) => ({ from: d.from, to: d.to, bytes: d.bytes }));
  return [...ledger, ...readOriginalNames(plexRenameConfig.originalNamesFile)];
}

/**
 * Hold every episode rename that the evidence contradicts (identity.ts). Only shows with
 * a rename waiting are checked, but then ALL the show's files take part: a neighbour that
 * is already named can be the one that shows a season is numbered one out. Fails closed:
 * if TMDB can't be read for a season, its renames wait for the next run.
 */
async function holdDoubtfulRenames(
  ctx: JobContext,
  entries: PlanEntry[],
  details: ReadonlyMap<string, DiscoverDetail>,
  originalPath: (path: string, bytes: number | undefined) => string,
  fetchSeason: SeasonFetcher,
): Promise<PlanEntry[]> {
  const waiting = new Map<string, Set<number>>(); // show → seasons with a rename waiting
  for (const e of entries) {
    const d = details.get(e.key);
    if (e.decision.kind !== 'rename' || d?.kind !== 'episode' || !d.show) continue;
    const seasons = waiting.get(d.show.ratingKey) ?? new Set<number>();
    for (const ep of d.episodes ?? []) if (ep.season < 1900) seasons.add(ep.season);
    waiting.set(d.show.ratingKey, seasons);
  }
  if (waiting.size === 0) return entries;
  ctx.log(`Identity checks: ${waiting.size} show(s) have a rename waiting. Comparing original names and running times with Plex and TMDB.`);

  const byShow = new Map<string, { key: string; d: DiscoverDetail }[]>();
  for (const [key, d] of details) {
    if (d.kind !== 'episode' || !d.show || !waiting.has(d.show.ratingKey)) continue;
    byShow.set(d.show.ratingKey, [...(byShow.get(d.show.ratingKey) ?? []), { key, d }]);
  }

  const holds = new Map<string, Hold>();
  for (const [showKey, seasons] of waiting) {
    const rows = byShow.get(showKey) ?? [];
    const show = rows[0].d.show!;
    const catalogue = new Map<number, CatalogueEpisode[] | null>();
    const unread = new Map<number, string>();
    if (show.tmdbId === undefined) {
      ctx.log(`  "${show.title}" has no TMDB id: checked against Plex's own titles only.`);
    } else {
      for (const season of seasons) {
        try {
          catalogue.set(season, await fetchSeason(show.tmdbId, season));
        } catch (err) {
          unread.set(season, err instanceof Error ? err.message : String(err));
          ctx.log(`  ⚠ "${show.title}" season ${season}: TMDB could not be read (${unread.get(season)}), so its renames wait for the next run.`, 'warn');
        }
      }
    }
    const files: IdentityFile[] = rows.map(({ key, d }) => ({
      key,
      evidenceName: posixBasename(originalPath(d.file, d.partSize)),
      episodes: d.episodes ?? [],
      minutes: d.durationMs ? d.durationMs / 60_000 : undefined,
    }));
    for (const [key, hold] of checkShowIdentity(files, catalogue)) holds.set(key, hold);
    for (const { key, d } of rows) {
      const season = d.episodes?.[0]?.season;
      if (season !== undefined && unread.has(season) && !holds.has(key)) {
        holds.set(key, { reason: 'catalogue-unavailable', detail: `TMDB could not be read for season ${season} (${unread.get(season)}), so the name could not be checked` });
      }
    }
  }

  return entries.map((e) => {
    const hold = e.decision.kind === 'rename' ? holds.get(e.key) : undefined;
    return hold ? { key: e.key, decision: { kind: 'skip', reason: hold.reason, detail: hold.detail } } : e;
  });
}

/** Was this file already held for a reason worth a push on the previous run? Then it has been announced. */
function wasReportedBefore(key: string): boolean {
  const prior = getWorkItem(JOB_NAME, key)?.detail;
  if (!prior) return false;
  try {
    return HOLDS_TO_REPORT.has((JSON.parse(prior) as PlanDetail).reason ?? '');
  } catch {
    return false;
  }
}

/** One push for what is newly held: seasons, not files, because that is how these get fixed. */
async function reportNewHolds(ctx: JobContext, held: { d: DiscoverDetail; detail: PlanDetail }[], pushFn: typeof push): Promise<void> {
  if (held.length === 0) return;
  const seasons = new Map<string, { files: number; why: string }>();
  for (const { d, detail } of held) {
    const at = `${d.show?.title ?? d.name} season ${d.episodes?.[0]?.season ?? '?'}`;
    const s = seasons.get(at) ?? { files: 0, why: '' };
    s.files++;
    if (!s.why && detail.reason !== 'season-on-hold') s.why = detail.reasonDetail ?? '';
    seasons.set(at, s);
  }
  const clip = (t: string) => (t.length > 320 ? `${t.slice(0, 319)}…` : t);
  const lines = [...seasons].slice(0, PUSH_SEASONS).map(([at, s]) => clip(`• ${at}: ${s.files} file(s)${s.why ? `. ${s.why}` : ''}`));
  if (seasons.size > PUSH_SEASONS) lines.push(`…and ${seasons.size - PUSH_SEASONS} more season(s), on the run page.`);
  const res = await pushFn('Plex rename: files left alone', `These don't look like what Plex says they are, so they were not renamed:\n${lines.join('\n')}`, {
    tags: 'mag',
    job: JOB_NAME,
  });
  ctx.log(res.ok ? `Sent one push about ${held.length} newly held file(s) in ${seasons.size} season(s).` : `⚠ The push about newly held files failed (${res.error ?? 'unknown error'}). They are listed above.`, res.ok ? 'info' : 'warn');
}

/**
 * Compute each discovered file's canonical-rename decision via the naming engine,
 * RECOMPUTED every run (plans are derived state; both the metadata and the engine
 * improve over time). Every episode rename is then checked against the file's original
 * name, its running time and TMDB's episode list, and held when they contradict Plex.
 * Sidecar enumeration and every on-disk check belong to the next stage (verify), so this
 * one passes `siblings: []` and leaves `.plexmatch`-existence to verify.
 */
export async function runPlan(ctx: JobContext, opts: PlanOverrides = {}): Promise<void> {
  const readRows = opts.readDiscoverRows ?? (() => ledgerSuccessRows(DISCOVER_JOB));
  const decide = opts.decide ?? decideRename;
  const readMoves = opts.readMoves ?? recordedMoves;
  const fetchSeason = opts.fetchSeason ?? fetchCatalogueSeason;
  const pushFn = opts.push ?? push;

  ctx.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  ctx.log('plex-rename-plan starting: names from Plex metadata, checked against original names and TMDB. Recomputed every run, changes nothing.');

  const rows = readRows();
  ctx.log(`Discover snapshots to plan against: ${rows.length}`);
  ctx.progress(5, `${rows.length} snapshot(s)`);

  // Library roots are reconstructed from the snapshots themselves (each carries
  // the Plex-reported root it lives under) — no separate config/env source.
  const roots: LibraryRoot[] = [];
  const seenRoots = new Set<string>();
  for (const row of rows) {
    const d = row.detail as DiscoverDetail;
    if (d?.rootPath && !seenRoots.has(pathKey(d.rootPath))) {
      seenRoots.add(pathKey(d.rootPath));
      roots.push({ path: d.rootPath, kind: d.kind === 'movie' ? 'movie' : 'tv' });
    }
  }
  ctx.log(`Library roots in play: ${roots.map((r) => `${r.path} [${r.kind}]`).join(' · ') || 'none'}`);

  // Every currently-known file path — the "does this target already exist on
  // disk (as far as Plex knows)" set for the plan-level collision pass.
  const existingPaths = new Set<string>();
  for (const row of rows) {
    const d = row.detail as DiscoverDetail;
    if (d?.file) existingPaths.add(pathKey(d.file));
  }

  // One folder per show: pick each show's HOME root (the share already holding
  // the most bytes of it) so a show split across shares consolidates into a
  // single tree — the minority share's files plan a cross-share move.
  const homeRoots = chooseShowHomeRoots(
    rows.map((row) => {
      const d = row.detail as DiscoverDetail;
      return { showRatingKey: d?.show?.ratingKey, rootPath: d?.rootPath, bytes: d?.partSize };
    }),
  );
  // Narrate the split-show consolidation decisions with the byte math that
  // drove them, so a log reader can see WHY each home share won.
  const showBytes = new Map<string, Map<string, { bytes: number; files: number }>>();
  const showTitles = new Map<string, string>();
  for (const row of rows) {
    const d = row.detail as DiscoverDetail;
    if (!d?.show?.ratingKey || !d.rootPath) continue;
    showTitles.set(d.show.ratingKey, d.show.title);
    const per = showBytes.get(d.show.ratingKey) ?? new Map();
    const cur = per.get(d.rootPath) ?? { bytes: 0, files: 0 };
    cur.bytes += d.partSize ?? 0;
    cur.files += 1;
    per.set(d.rootPath, cur);
    showBytes.set(d.show.ratingKey, per);
  }
  let splitCount = 0;
  for (const [rk, per] of showBytes) {
    if (per.size < 2) continue;
    splitCount++;
    const home = homeRoots.get(rk);
    const parts = [...per.entries()]
      .map(([root, v]) => `${root}: ${v.files} file(s), ${(v.bytes / 1e9).toFixed(1)} GB${home && pathKey(root) === pathKey(home) ? '  ← HOME (majority bytes)' : ''}`)
      .join(' · ');
    ctx.log(`  ⇄ split show "${showTitles.get(rk)}" — ${parts}`);
  }
  ctx.log(`Split shows consolidating to their majority share: ${splitCount}`);

  const entries: PlanEntry[] = [];
  const detailByKey = new Map<string, DiscoverDetail>();
  // Every file, also the ones outside a limited run: the identity checks look at whole shows.
  const everyFile = new Map<string, DiscoverDetail>();
  for (const row of rows) {
    const d = row.detail as DiscoverDetail;
    if (!d?.file) continue;
    everyFile.set(row.itemKey, d);
    if (!ctx.rootAllowed(row.itemKey)) continue;
    detailByKey.set(row.itemKey, d);
    const input: RenameInput = {
      kind: d.kind,
      file: d.file,
      partId: d.partId,
      partSize: d.partSize,
      mediaCount: d.mediaCount,
      partCount: d.partCount,
      partIndex: d.partIndex,
      movie: d.movie,
      show: d.show,
      episodes: d.episodes,
      siblings: [], // sidecars are enumerated from the REAL listing by verify
      roots,
      homeRootPath: d.show?.ratingKey ? homeRoots.get(d.show.ratingKey) : undefined,
    };
    entries.push({ key: row.itemKey, decision: decide(input) });
  }

  const originalPath = originalPathResolver(readMoves());
  const checked = await holdDoubtfulRenames(ctx, entries, everyFile, originalPath, fetchSeason);
  const finalized = finalizePlan(checked, existingPaths);
  const newlyHeld: { d: DiscoverDetail; detail: PlanDetail }[] = [];

  let renames = 0;
  let canonical = 0;
  let skips = 0;
  const skipReasons = new Map<string, number>();

  finalized.forEach((entry, i) => {
    const d = detailByKey.get(entry.key)!;
    let detail: PlanDetail;
    if (entry.decision.kind === 'rename') {
      renames++;
      const homeRoot = d.show?.ratingKey ? homeRoots.get(d.show.ratingKey) : undefined;
      const targetRootPath = homeRoot ?? d.rootPath;
      const crossShare = d.rootPath && targetRootPath && pathKey(d.rootPath) !== pathKey(targetRootPath);
      detail = {
        name: d.name,
        decision: 'rename',
        from: d.file,
        to: entry.decision.targetPath,
        rootPath: d.rootPath,
        targetRootPath,
        ops: entry.decision.ops,
      };
      ctx.log(`  → RENAME "${d.name}"${crossShare ? '  [CROSS-SHARE consolidation]' : ''} (${((d.partSize ?? 0) / 1e9).toFixed(2)} GB)`);
      ctx.log(`      from: ${d.file}`);
      ctx.log(`      to:   ${entry.decision.targetPath}`);
      if (entry.decision.leftBehind.length > 0) {
        ctx.log(`      leaving behind in the old folder: ${entry.decision.leftBehind.join(' · ')}`);
      }
    } else if (entry.decision.kind === 'already-canonical') {
      canonical++;
      detail = { name: d.name, decision: 'already-canonical', from: d.file, to: entry.decision.targetPath };
      ctx.log(`  ✓ already canonical: "${d.name}" at ${d.file}`);
    } else {
      skips++;
      skipReasons.set(entry.decision.reason, (skipReasons.get(entry.decision.reason) ?? 0) + 1);
      detail = {
        name: d.name,
        decision: 'skip',
        from: d.file,
        reason: entry.decision.reason,
        reasonDetail: entry.decision.detail,
      };
      ctx.log(`  ⊘ skip (${entry.decision.reason}) "${d.name}" — ${entry.decision.detail}`);
      if (HOLDS_TO_REPORT.has(entry.decision.reason) && !wasReportedBefore(entry.key)) newlyHeld.push({ d, detail });
    }
    markWorkItem(JOB_NAME, entry.key, 'success', { detail });
    if ((i + 1) % 100 === 0) ctx.progress(10 + Math.round((85 * (i + 1)) / finalized.length), `${i + 1}/${finalized.length} planned`);
  });

  await reportNewHolds(ctx, newlyHeld, pushFn);

  if (ctx.selectedRoots() === null) {
    const pruned = pruneSnapshotRows(JOB_NAME, finalized.map((e) => e.key));
    if (pruned > 0) ctx.log(`Pruned ${pruned} stale plan row(s) for keys discover no longer produces.`);
  }

  ctx.log('═══════════════ PLAN SUMMARY ═══════════════');
  ctx.log(`Planned: ${finalized.length} · rename: ${renames} · already-canonical: ${canonical} · skip: ${skips}`);
  for (const [reason, n] of [...skipReasons.entries()].sort((a, b) => b[1] - a[1])) {
    ctx.log(`  skip breakdown — ${reason}: ${n}`);
  }
  ctx.log('═════════════════════════════════════════');
  ctx.progress(100, `${renames} rename(s) planned, ${canonical} already canonical, ${skips} skipped`);
}
