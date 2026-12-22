import type { JobContext } from '../../../core/types.js';
import { listSuccessWorkItems, markWorkItem, pruneSnapshotRows } from '../../../db/store.js';
import { fetchCatalogueSeason, fetchEpisodeOrder, fetchShowOrderings, hasOwnOrder, plexOrderValue, type OrderEntry, type OrderFetcher, type OrderingReader, type SeasonFetcher } from '../../plex-rename/catalogue.js';
import { plexRenameConfig } from '../../plex-rename/config.js';
import { fetchSections, probePlexHealth, type PlexHealth } from '../../plex-rename/lib.js';
import { posixBasename } from '../../plex-rename/naming.js';
import { originalPathResolver, type MoveRecord } from '../../plex-rename/original-names.js';
import { walkLibraryParts, type PlexFetchOverrides } from '../../plex-rename/stages/discover.js';
import { recordedMoves } from '../../plex-rename/stages/plan.js';
import type { DiscoverDetail } from '../../plex-rename/types.js';
import { episodeCheckConfig } from '../config.js';
import type { OrderDetail } from '../contracts.js';
import { chooseOrder, usualListIsWrong, type OrderFile } from '../orders.js';
import { liveOrderPlex, orderRecordDir, putOrderBack, readOrderRecords, switchOrder, type Expected, type OrderPlex, type SwitchTiming } from '../switching.js';

export const JOB_NAME = 'plex-episode-check-order';

export interface OrderOverrides {
  plex?: PlexFetchOverrides;
  order?: OrderPlex;
  readOrderings?: OrderingReader;
  fetchSeason?: SeasonFetcher;
  fetchOrder?: OrderFetcher;
  readMoves?: () => MoveRecord[];
  probeHealth?: () => Promise<PlexHealth>;
  ordersDir?: string;
  enabled?: boolean;
  maxShows?: number;
  timing?: SwitchTiming;
  now?: () => Date;
}

const GROUP = plexOrderValue('');

export async function runOrder(ctx: JobContext, opts: OrderOverrides = {}): Promise<void> {
  const enabled = opts.enabled ?? episodeCheckConfig.orderEnabled;
  const maxShows = opts.maxShows ?? episodeCheckConfig.maxOrdersPerRun;
  const ordersDir = opts.ordersDir ?? episodeCheckConfig.ordersDir;
  const plex = opts.order ?? liveOrderPlex;
  const timing = opts.timing ?? { timeoutMs: episodeCheckConfig.orderTimeoutMs, pollMs: episodeCheckConfig.orderPollMs };
  const fetchSeason = opts.fetchSeason ?? fetchCatalogueSeason;
  const fetchOrder = opts.fetchOrder ?? fetchEpisodeOrder;
  const now = opts.now ?? (() => new Date());
  const log = (m: string, l?: 'info' | 'warn' | 'error') => ctx.log(m, l);
  ctx.log(`plex-episode-check-order starting: does every show use the episode order its files follow? ${enabled ? `At most ${maxShows} show(s) are switched this run.` : 'SWITCHED OFF (PLEX_EPISODE_ORDER_ENABLED=0): only looking.'}`);

  // ── A crash last time: put that show back first ──
  for (const { dir, record } of readOrderRecords(ordersDir).filter((r) => r.record.status === 'started')) {
    ctx.log(`⚠ "${record.show}" was being switched when the last run stopped. Putting it back.`, 'warn');
    await putOrderBack(plex, dir, record, 'rolled-back', timing, log);
  }
  const before = new Map(readOrderRecords(ordersDir).map((r) => [r.record.showKey, r.record]));

  // ── Plex: every show, its files, and its ordering setting ──
  const unread: string[] = [];
  const listSections = opts.plex?.fetchSections ?? fetchSections;
  const { entries } = await walkLibraryParts(
    { ...opts.plex, fetchSections: async () => (await listSections()).filter((s) => s.key === plexRenameConfig.tvSection) },
    {
      onItemError(title, message) {
        unread.push(title);
        ctx.log(`  ✗ "${title}" could not be read from Plex: ${message}`, 'warn');
      },
      onItemProgress(_s, i, total) {
        if (i % 50 === 0) ctx.progress(Math.round((40 * i) / total), `${i}/${total} shows read from Plex`);
      },
    },
  );
  if (entries.length === 0) throw new Error('Plex listed no episodes at all, so nothing was checked.');
  const shows = new Map<string, DiscoverDetail[]>();
  for (const d of entries) if (d.show) shows.set(d.show.ratingKey, [...(shows.get(d.show.ratingKey) ?? []), d]);
  const orderings = await (opts.readOrderings ?? fetchShowOrderings)([...shows.keys()]);
  const originalPath = originalPathResolver((opts.readMoves ?? recordedMoves)());
  ctx.log(`${shows.size} show(s). ${[...orderings.values()].filter(hasOwnOrder).length} already have an order of their own and are left alone.`);

  // ── Which order do the files follow? ──
  const found = new Map<string, OrderDetail>();
  const ready: { key: string; expected: Expected[] }[] = [];
  let i = 0;
  let looked = 0;
  for (const [key, rows] of shows) {
    i++;
    if (i % 25 === 0) ctx.progress(40 + Math.round((30 * i) / shows.size), `${i}/${shows.size} shows checked`);
    const show = rows[0].show!;
    const ordering = orderings.get(key);
    if (!ordering) {
      unread.push(show.title);
      continue;
    }
    const groups = ordering.offers.filter((o) => o.value.startsWith(GROUP));
    if (show.tmdbId === undefined || hasOwnOrder(ordering) || groups.length === 0) continue;
    const files: OrderFile[] = rows
      .filter((d) => (d.episodes ?? []).length > 0 && d.episodes!.every((e) => e.season >= 0 && e.season < 1900))
      .map((d) => ({
        key: d.file,
        evidenceName: posixBasename(originalPath(d.file, d.partSize)),
        episodes: d.episodes!,
        minutes: d.durationMs ? d.durationMs / 60_000 : undefined,
        watched: d.watched,
      }));
    try {
      const usual: OrderEntry[] = [];
      for (const s of new Set(files.flatMap((f) => f.episodes.map((e) => e.season)))) usual.push(...(await fetchSeason(show.tmdbId, s)).map((e) => ({ ...e, aired: `${e.season}x${e.episode}` })));
      // The other orders are only worth a request when the usual list gets a file wrong.
      if (usualListIsWrong(files, usual)) {
        looked++;
        const orders = [];
        for (const g of groups) orders.push(await fetchOrder(g.value.slice(GROUP.length)));
        const answer = chooseOrder(files, usual, orders, ordering);
        if (answer.kind === 'fine') continue;
        const detail: OrderDetail = {
          name: show.title,
          verdict: 'person',
          order: answer.order.name,
          files: files.length,
          changed: answer.kind === 'switch' ? answer.changed.length : answer.changed,
          example: answer.example,
          problems: answer.kind === 'person' ? answer.problems : [],
          value: plexOrderValue(answer.order.id),
        };
        const earlier = before.get(key);
        if (answer.kind === 'switch' && earlier) detail.problems.push(`it was switched to "${earlier.orderName}" before and ${earlier.status === 'undone' ? 'taken back by hand' : 'put back because it did not work'}`);
        if (detail.problems.length === 0) {
          detail.verdict = 'ready';
          // The files are judged by the English titles, but Plex will show them in the show's own language.
          const shown = ordering.language ? await fetchOrder(answer.order.id, ordering.language) : answer.order;
          const byNumber = new Map(shown.entries.map((e) => [`${e.season}x${e.episode}`, e]));
          ready.push({ key, expected: files.map((f) => ({ path: f.key, episodes: f.episodes.map((e) => ({ season: e.season, episode: e.episode, title: byNumber.get(`${e.season}x${e.episode}`)?.title ?? '' })) })) });
        }
        found.set(key, detail);
        ctx.log(`${detail.verdict === 'ready' ? '✓' : '✋'} ${detail.name}: ${detail.verdict === 'ready' ? `all ${detail.files} file(s) follow "${detail.order}", ${detail.changed} episode(s) get another title` : `"${detail.order}" looks better, but is not certain`}`);
        ctx.log(`    ${detail.example}`);
        for (const p of detail.problems) ctx.log(`    why not automatic: ${p}`);
      }
    } catch (err) {
      unread.push(show.title);
      ctx.log(`  ✗ TMDB could not be read for "${show.title}": ${err instanceof Error ? err.message : err}`, 'warn');
    }
  }

  // ── Switch the certain ones ──
  let switched = 0;
  if (enabled && ready.length > 0) {
    const health = await (opts.probeHealth ?? (() => probePlexHealth(plexRenameConfig.healthProbeTimeoutMs)))();
    if (!health.ok) ctx.log(`Plex is not answering properly (${health.error}), so no show is switched this week.`, 'warn');
    else {
      for (const [n, r] of ready.entries()) {
        const d = found.get(r.key)!;
        if (n >= maxShows) {
          ctx.log(`"${d.name}" waits for the next run: at most ${maxShows} show(s) are switched per run.`);
          continue;
        }
        ctx.log(`Switching "${d.name}" to "${d.order}".`);
        ctx.progress(70 + Math.round((28 * n) / Math.min(ready.length, maxShows)), `switching ${d.name}`);
        const at = now();
        const dir = orderRecordDir(ordersDir, d.name, at);
        const why = await switchOrder(plex, dir, { name: d.name, key: r.key, before: orderings.get(r.key)!.value, after: d.value, orderName: d.order, expected: r.expected }, at, timing, log);
        if (why === null) {
          found.set(r.key, { ...d, verdict: 'switched', record: dir, switchedAt: at.toISOString() });
          switched++;
        } else {
          found.set(r.key, { ...d, verdict: 'person', problems: [`it was tried and put back: ${why}`] });
        }
      }
    }
  }

  // ── Record ──
  for (const [key, detail] of found) markWorkItem(JOB_NAME, key, 'success', { detail });
  // A switched show has an order of its own from now on, so it is never found again: keep its row.
  const kept = listSuccessWorkItems(JOB_NAME).filter((r) => (JSON.parse(r.detail ?? 'null') as OrderDetail | null)?.verdict === 'switched').map((r) => r.item_key);
  if (unread.length === 0) pruneSnapshotRows(JOB_NAME, [...found.keys(), ...kept]);
  const people = [...found.values()].filter((d) => d.verdict === 'person').length;
  ctx.log(`Compared ${looked} show(s) with their other orders. ${switched} switched, ${ready.length - switched} certain but not switched, ${people} not certain.`);
  ctx.progress(100, `${switched} show(s) switched`);
  if (unread.length > 0) throw new Error(`${unread.length} show(s) could not be read (${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ', …' : ''}), so the check is incomplete. The rest is recorded above.`);
}
