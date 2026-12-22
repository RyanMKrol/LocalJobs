import type { JobContext } from '../../../core/types.js';
import { markWorkItem, pruneSnapshotRows } from '../../../db/store.js';
import { fetchCatalogueSeason, fetchEpisodeOrder, fetchShowOrderings, hasOwnOrder, seasonReader, type OrderFetcher, type OrderingReader, type SeasonFetcher } from '../../plex-rename/catalogue.js';
import { plexRenameConfig } from '../../plex-rename/config.js';
import { checkShowIdentity, HOLDS_TO_REPORT, type CatalogueEpisode, type Hold, type IdentityFile } from '../../plex-rename/identity.js';
import { fetchSections } from '../../plex-rename/lib.js';
import { decideRename, inDoubledYearFolder, posixBasename, posixDirname, type LibraryRoot } from '../../plex-rename/naming.js';
import { originalPathResolver, type MoveRecord } from '../../plex-rename/original-names.js';
import { walkLibraryParts, type PlexFetchOverrides } from '../../plex-rename/stages/discover.js';
import { recordedMoves } from '../../plex-rename/stages/plan.js';
import type { DiscoverDetail } from '../../plex-rename/types.js';
import { episodeCheckConfig } from '../config.js';
import { ledgerSuccessRows } from '../../plex-rename/stages/ledger.js';
import { unsound, type OrderDetail, type SeasonDetail } from '../contracts.js';
import { readRecords, type CorrectionRecord } from '../moves.js';
import { solveSeason } from '../solve.js';
import { JOB_NAME as ORDER_JOB } from './order.js';

export const JOB_NAME = 'plex-episode-check-survey';

export interface SurveyOverrides {
  plex?: PlexFetchOverrides;
  fetchSeason?: SeasonFetcher;
  fetchOrder?: OrderFetcher;
  readOrderings?: OrderingReader;
  /** What the order stage found, by show. */
  readOrders?: () => { itemKey: string; detail: unknown }[];
  readMoves?: () => MoveRecord[];
  readCorrections?: () => CorrectionRecord[];
}

export const seasonKey = (showKey: string, season: number) => `${showKey}::s${String(season).padStart(2, '0')}`;
const fileId = (path: string, bytes: number | undefined) => `${path}|${bytes}`;

/** One season's files → the right names, or the reasons there is no certain answer. */
export function settleSeason(
  rows: DiscoverDetail[],
  files: IdentityFile[],
  catalogue: CatalogueEpisode[] | null,
  roots: LibraryRoot[],
  correctedBefore: ReadonlySet<string>,
): Pick<SeasonDetail, 'problems' | 'moves' | 'expect'> {
  const person = (...problems: string[]) => ({ problems, moves: [], expect: [] });
  if (!catalogue) return person('the show has no TMDB id to check against');
  if (rows[0].episodes?.[0]?.season === 0) return person('specials are never renumbered automatically');
  const odd = rows.find((d) => d.mediaCount > 1 || d.partCount > 1);
  if (odd) return person(`${odd.name} has two versions or is split over two files`);
  if (rows.some((d) => !d.partSize)) return person('Plex does not give the size of every file');
  if (rows.some((d) => correctedBefore.has(fileId(d.file, d.partSize)))) return person('its files were corrected before, and it looks wrong again');
  if (new Set(rows.map((d) => posixDirname(d.file))).size > 1) return person('its files are in more than one folder');

  const solution = solveSeason(files, catalogue);
  if (!solution.ok) return person(...solution.problems);

  const moves: SeasonDetail['moves'] = [];
  const expect: SeasonDetail['expect'] = [];
  for (const [i, d] of rows.entries()) {
    const episodes = solution.assigned.get(files[i].key)!;
    const named = decideRename({
      ...d,
      show: { ...d.show!, keepDoubledYear: inDoubledYearFolder(d.file) },
      episodes: episodes.map((c) => ({ ratingKey: '', season: c.season, episode: c.episode, title: c.title })),
      siblings: [],
      roots,
    });
    if (named.kind === 'skip') return person(`${d.name} can't be named: ${named.detail}`);
    expect.push({ path: named.targetPath, episodes: episodes.map((c) => c.episode) });
    if (named.targetPath !== d.file) moves.push({ from: d.file, to: named.targetPath, bytes: d.partSize! });
  }
  if (moves.length === 0) return person('the numbers are right already, only Plex disagrees');
  // Marks belong to the episode, not the file: after a renumbering they would sit on the wrong one.
  const moving = new Set(moves.map((m) => m.from));
  const watched = rows.filter((d) => d.watched && moving.has(d.file));
  if (watched.length > 0) return person(`${watched.map((d) => d.name).join(', ')} has a watched mark or a resume point, which has to move with it`);
  return { problems: [], moves, expect };
}

export async function runSurvey(ctx: JobContext, opts: SurveyOverrides = {}): Promise<void> {
  const fetchSeason = opts.fetchSeason ?? fetchCatalogueSeason;
  ctx.log('plex-episode-check-survey starting: is every TV file the episode Plex says it is? Read-only.');

  // ── Plex: the TV section only, live ──
  const unreadShows: string[] = [];
  const listSections = opts.plex?.fetchSections ?? fetchSections;
  const { entries, roots } = await walkLibraryParts(
    { ...opts.plex, fetchSections: async () => (await listSections()).filter((s) => s.key === plexRenameConfig.tvSection) },
    {
      onItemError(title, message) {
        unreadShows.push(title);
        ctx.log(`  ✗ "${title}" could not be read from Plex: ${message}`, 'warn');
      },
      onItemProgress(_s, i, total) {
        if (i % 50 === 0) ctx.progress(Math.round((30 * i) / total), `${i}/${total} shows read from Plex`);
      },
    },
  );
  // An empty answer is a Plex problem, not a clean library.
  if (entries.length === 0) throw new Error('Plex listed no episodes at all, so nothing was checked.');
  const shows = new Map<string, DiscoverDetail[]>();
  for (const d of entries) if (d.show) shows.set(d.show.ratingKey, [...(shows.get(d.show.ratingKey) ?? []), d]);
  ctx.log(`${entries.length} episode file(s) in ${shows.size} show(s).`);

  const originalPath = originalPathResolver((opts.readMoves ?? recordedMoves)());
  const corrections = (opts.readCorrections ?? (() => readRecords(episodeCheckConfig.correctionsDir).map((r) => r.record)))();
  const correctedBefore = new Set(
    corrections.filter((r) => r.status !== 'rolled-back').flatMap((r) => r.files.flatMap((m) => [fileId(m.from, m.bytes), fileId(m.to, m.bytes)])),
  );
  ctx.log(`Seasons corrected before: ${corrections.length}.`);

  const orderings = await (opts.readOrderings ?? fetchShowOrderings)([...shows.keys()]);
  const orders = new Map((opts.readOrders ?? (() => ledgerSuccessRows(ORDER_JOB)))().map((r) => [r.itemKey, r.detail as OrderDetail]));

  // ── TMDB and the check, show by show ──
  const unreadSeasons: string[] = [];
  const found: { key: string; detail: SeasonDetail }[] = [];
  let unmatched = 0;
  let seasonsChecked = 0;
  let i = 0;
  for (const [showKey, rows] of shows) {
    i++;
    const show = rows[0].show!;
    const seasons = new Set(rows.flatMap((d) => (d.episodes ?? []).map((e) => e.season)).filter((s) => s >= 0 && s < 1900));
    const catalogue = new Map<number, CatalogueEpisode[] | null>();
    const unread = new Set<number>();
    const ordering = orderings.get(showKey);
    const otherOrder = orders.get(showKey);
    if (show.tmdbId !== undefined) {
      const readSeason = seasonReader(ordering, show.tmdbId, fetchSeason, opts.fetchOrder ?? fetchEpisodeOrder);
      for (const s of seasons) {
        try {
          catalogue.set(s, await readSeason(s));
        } catch (err) {
          unread.add(s);
          unreadSeasons.push(`${show.title} season ${s}`);
          ctx.log(`  ✗ TMDB could not be read for "${show.title}" season ${s}: ${err instanceof Error ? err.message : err}`, 'warn');
        }
      }
    }
    const files: IdentityFile[] = rows.map((d) => ({
      key: d.file,
      evidenceName: posixBasename(originalPath(d.file, d.partSize)),
      episodes: d.episodes ?? [],
      minutes: d.durationMs ? d.durationMs / 60_000 : undefined,
    }));
    const holds = checkShowIdentity(files, catalogue);
    unmatched += [...holds.values()].filter((h) => h.reason === 'unmatched-episode').length;

    for (const s of seasons) {
      if (unread.has(s)) continue;
      seasonsChecked++;
      const at = files.map((f, n) => ({ f, d: rows[n] })).filter(({ f }) => f.episodes[0]?.season === s);
      const held = at.map(({ f }) => holds.get(f.key)).filter((h): h is Hold => h !== undefined && HOLDS_TO_REPORT.has(h.reason));
      if (held.length === 0) continue;
      const wrong = held.filter((h) => h.reason !== 'plex-out-of-date');
      const first = wrong.find((h) => h.reason !== 'season-on-hold') ?? held[0];
      // Renumbering to the usual list would be wrong for a show that belongs in another order (Freaks and Geeks
      // would end up in broadcast order), so those are never corrected here.
      const orderProblem = hasOwnOrder(ordering)
        ? 'the show has an episode order of its own in Plex'
        : otherOrder && otherOrder.verdict !== 'switched'
          ? `another episode order ("${otherOrder.order}") may fit this show better`
          : null;
      const settled =
        wrong.length === 0
          ? { problems: [], moves: [], expect: [] }
          : orderProblem
            ? { problems: [orderProblem], moves: [], expect: [] }
            : settleSeason(at.map((x) => x.d), at.map((x) => x.f), catalogue.get(s) ?? null, roots, correctedBefore);
      const detail: SeasonDetail = {
        name: `${show.title} season ${s}`,
        verdict: wrong.length === 0 ? 'refresh' : settled.moves.length > 0 ? 'correct' : 'person',
        showKey,
        season: s,
        folder: posixDirname(at[0].d.file),
        files: at.length,
        example: first.detail,
        ...settled,
        allFiles: at.map(({ d }) => ({ path: d.file, bytes: d.partSize ?? 0 })),
      };
      const bad = detail.verdict === 'correct' ? unsound(detail) : null;
      if (bad) Object.assign(detail, { verdict: 'person', problems: [bad], moves: [], expect: [] } satisfies Partial<SeasonDetail>);
      found.push({ key: seasonKey(showKey, s), detail });
    }
    if (i % 25 === 0) ctx.progress(30 + Math.round((65 * i) / shows.size), `${i}/${shows.size} shows checked`);
  }

  // ── Record and narrate ──
  for (const { key, detail: d } of found) {
    ctx.log(`${d.verdict === 'correct' ? '✓ can be corrected' : d.verdict === 'person' ? '✋ needs a person' : '↻ Plex needs a refresh'}: ${d.name} (${d.files} files)`);
    ctx.log(`    ${d.example}`);
    for (const p of d.problems) ctx.log(`    why not automatic: ${p}`);
    for (const m of d.moves) ctx.log(`    ${posixBasename(m.from)} → ${posixBasename(m.to)}`);
    markWorkItem(JOB_NAME, key, 'success', { detail: d });
  }
  const incomplete = [...unreadShows, ...unreadSeasons];
  if (incomplete.length === 0) pruneSnapshotRows(JOB_NAME, found.map((f) => f.key));
  const n = (v: SeasonDetail['verdict']) => found.filter((f) => f.detail.verdict === v).length;
  ctx.log(`Checked ${seasonsChecked} season(s). ${n('correct')} can be corrected, ${n('person')} need a person, ${n('refresh')} need a Plex refresh. ${unmatched} episode(s) have no match in Plex yet.`);
  ctx.progress(100, `${found.length} doubtful season(s) of ${seasonsChecked}`);
  if (incomplete.length > 0) {
    throw new Error(`${incomplete.length} show(s) or season(s) could not be read (${incomplete.slice(0, 5).join(', ')}${incomplete.length > 5 ? ', …' : ''}), so the check is incomplete. The rest is recorded above.`);
  }
}
