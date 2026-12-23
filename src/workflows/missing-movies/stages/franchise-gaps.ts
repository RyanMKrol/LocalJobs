import { existsSync, readFileSync } from 'node:fs';
import { QuotaExceededError, callService } from '../../../core/services.js';
import type { JobContext } from '../../../engine/index.js';
import { isFilmOutAtHome } from '../../../core/home-release.js';
import { tmdbGet } from '../../../core/plex-client.js';
import { buildOwnedSet, collectionGaps, collectionOwnedExample } from '../../movies/movies.js';
import type {
  FranchiseGap,
  FranchiseGapsFile,
  MovieSnapshotFile,
  TmdbCollectionDetail,
  TmdbMovieAvailability,
  TmdbMovieDetail,
} from '../../movies/types.js';
import { missingMoviesConfig } from '../config.js';
import { ensureDirs, writeJsonFile } from '../lib.js';

/** Fetch one TMDB `/movie/{id}` detail (injectable for tests). */
export type MovieFetch = (tmdbId: number) => Promise<TmdbMovieDetail>;
/** Fetch one TMDB `/collection/{id}` detail (injectable for tests). */
export type CollectionFetch = (collectionId: number) => Promise<TmdbCollectionDetail>;
/** Fetch one film's release dates and watch providers (injectable for tests). */
export type AvailabilityFetch = (tmdbId: number) => Promise<TmdbMovieAvailability>;

export interface FranchiseGapsOpts {
  /** Override "now" (tests). Defaults to a fresh Date. */
  now?: Date;
  /** Override the snapshot input path (tests). */
  snapshotFile?: string;
  /** Override the gaps output path (tests). */
  gapsFile?: string;
  /** Override the /movie fetch (tests). Defaults to the rate-limited tmdb service. */
  fetchMovie?: MovieFetch;
  /** Override the /collection fetch (tests). Defaults to the rate-limited tmdb service. */
  fetchCollection?: CollectionFetch;
  /** Override the release dates and providers fetch (tests). Defaults to the rate-limited tmdb service. */
  fetchAvailability?: AvailabilityFetch;
}

const defaultMovieFetch: MovieFetch = (id) =>
  callService('tmdb', () => tmdbGet<TmdbMovieDetail>(`/movie/${id}`), { cacheKey: `tmdb:/movie/${id}` });
const defaultCollectionFetch: CollectionFetch = (id) =>
  callService('tmdb', () => tmdbGet<TmdbCollectionDetail>(`/collection/${id}`), {
    cacheKey: `tmdb:/collection/${id}`,
  });
const defaultAvailabilityFetch: AvailabilityFetch = (id) => {
  const path = `/movie/${id}?append_to_response=release_dates,watch/providers`;
  return callService('tmdb', () => tmdbGet<TmdbMovieAvailability>(path), { cacheKey: `tmdb:${path}` });
};

/**
 * Stage 2 — the DETERMINISTIC franchise-gap detector via the TMDB Collections
 * API. For each owned movie with a tmdbId: GET `/movie/{id}` → its
 * `belongs_to_collection`. For each DISTINCT collection: GET `/collection/{id}`
 * → `parts[]`; a gap is any RELEASED part whose tmdb id is NOT owned and that is
 * out at home in some country (one more `/movie/{id}` call per missing film; see
 * `isFilmOutAtHome`). A film only in cinemas is left out until it is. Dedupes
 * collection fetches (each fetched once even if several members are owned). NO
 * quality filter, NO skip heuristics — every factual gap is surfaced; the TMDB
 * rating rides along for context only. TMDB calls route through the shared
 * rate-limited `tmdb` service. RE-COMPUTES FRESH every run.
 */
export async function runFranchiseGaps(ctx: JobContext, opts: FranchiseGapsOpts = {}): Promise<void> {
  ensureDirs();
  const now = opts.now ?? new Date();
  const snapshotFile = opts.snapshotFile ?? missingMoviesConfig.snapshotOut;
  const gapsFile = opts.gapsFile ?? missingMoviesConfig.gapsOut;
  const fetchMovie = opts.fetchMovie ?? defaultMovieFetch;
  const fetchCollection = opts.fetchCollection ?? defaultCollectionFetch;
  const fetchAvailability = opts.fetchAvailability ?? defaultAvailabilityFetch;
  ctx.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  ctx.log('franchise-gaps starting');
  if (!existsSync(snapshotFile)) {
    throw new Error(`snapshot.json not found — run plex-movie-snapshot first (${snapshotFile}).`);
  }
  const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8')) as MovieSnapshotFile;
  const movies = snapshot.movies ?? [];
  const owned = buildOwnedSet(movies);
  const withTmdb = movies.filter((m) => m.tmdbId != null);
  ctx.log(`Loaded ${movies.length} movies (${withTmdb.length} with a tmdbId; owned set size ${owned.size}).`);

  let tmdbCalls = 0;
  let quotaHit = false;
  let movieFailed = 0;

  // ── Pass 1: discover the DISTINCT collection ids the library belongs to. ──
  ctx.log('Pass 1/2 — resolving each owned movie\'s collection (TMDB /movie/{id})…');
  const collectionIds = new Map<number, string>(); // id → name (best-effort)
  for (let i = 0; i < withTmdb.length; i++) {
    const m = withTmdb[i];
    ctx.progress((i / Math.max(withTmdb.length, 1)) * 60, `resolved ${i}/${withTmdb.length} movies`);
    try {
      const detail = await fetchMovie(m.tmdbId as number);
      tmdbCalls++;
      const coll = detail.belongs_to_collection;
      if (coll && typeof coll.id === 'number' && !collectionIds.has(coll.id)) {
        collectionIds.set(coll.id, coll.name ?? `Collection ${coll.id}`);
        ctx.log(`  • "${m.title}" → collection "${coll.name}" (#${coll.id})`);
      }
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        ctx.log(`tmdb ${err.window} cap reached (${err.used}/${err.cap}) — stopping gracefully; next run resumes.`, 'warn');
        quotaHit = true;
        break;
      }
      const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
      ctx.log(`  ✗ "${m.title}" (tmdb=${m.tmdbId}) — ${msg}`, 'warn');
      movieFailed++;
    }
  }
  ctx.log(`Distinct collections discovered: ${collectionIds.size}.`);

  // ── Pass 2: for each distinct collection, find released-not-owned parts. ──
  const gaps: FranchiseGap[] = [];
  const notOutAtHome: FranchiseGap[] = [];
  const collectionExamples: Record<string, { title: string; year: number | null }> = {};
  const ids = [...collectionIds.keys()];
  let collectionFailed = 0;
  let availabilityFailed = 0;
  if (!quotaHit) {
    ctx.log('Pass 2/2 — fetching each collection\'s parts (TMDB /collection/{id})…');
    for (let i = 0; i < ids.length; i++) {
      const cid = ids[i];
      ctx.progress(60 + (i / Math.max(ids.length, 1)) * 40, `checked ${i}/${ids.length} collections`);
      try {
        const detail = await fetchCollection(cid);
        tmdbCalls++;
        const collName = detail.name ?? collectionIds.get(cid) ?? `Collection ${cid}`;
        const found: FranchiseGap[] = [];
        for (const gap of collectionGaps(detail, owned, now)) {
          const label = `"${gap.title}"${gap.year ? ` (${gap.year})` : ''}`;
          try {
            const availability = await fetchAvailability(gap.tmdbId);
            tmdbCalls++;
            if (isFilmOutAtHome(availability, now)) {
              found.push(gap);
            } else {
              notOutAtHome.push(gap);
              ctx.log(`  … ${label} in "${collName}" is not out at home in any country yet, so it is left out`);
            }
          } catch (err) {
            if (err instanceof QuotaExceededError) throw err;
            const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
            ctx.log(`  ✗ ${label} (tmdb=${gap.tmdbId}): could not check whether it is out at home: ${msg}`, 'warn');
            availabilityFailed++;
          }
        }
        // Log every collection, whether or not it has gaps (no ledger row is written).
        if (found.length) {
          gaps.push(...found);
          const example = collectionOwnedExample(detail, owned);
          if (example) collectionExamples[collName] = example;
          ctx.log(`  ✓ "${collName}" — missing ${found.length}: ${found.map((g) => g.title).join(', ')}${example ? ` (you own: ${example.title}${example.year ? ` ${example.year}` : ''})` : ''}`);
        } else {
          ctx.log(`  ✓ "${collName}" — checked, nothing to list`);
        }
      } catch (err) {
        if (err instanceof QuotaExceededError) {
          ctx.log(`tmdb ${err.window} cap reached (${err.used}/${err.cap}) — stopping gracefully; next run resumes.`, 'warn');
          break;
        }
        const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
        ctx.log(`  ✗ collection #${cid} — ${msg}`, 'warn');
        collectionFailed++;
      }
    }
  }

  // Sort gaps for a stable, readable artifact (by collection, then year, then title).
  gaps.sort((a, b) =>
    a.collectionName.localeCompare(b.collectionName) ||
    (a.year ?? 0) - (b.year ?? 0) ||
    a.title.localeCompare(b.title));

  const out: FranchiseGapsFile = {
    generatedAt: new Date().toISOString(),
    collectionsChecked: collectionIds.size,
    gaps,
    collectionExamples,
    notOutAtHome,
  };
  writeJsonFile(gapsFile, out);

  ctx.progress(100, `${gaps.length} franchise gaps`);
  ctx.log('');
  ctx.log('═══════════════ FRANCHISE-GAPS SUMMARY ═══════════════');
  ctx.log(`Owned movies with a tmdbId: ${withTmdb.length} · TMDB calls: ${tmdbCalls}.`);
  ctx.log(`Distinct collections checked: ${collectionIds.size} · franchise gaps found: ${gaps.length}.`);
  ctx.log(`Missing but not out at home yet, left out: ${notOutAtHome.length}.`);
  if (movieFailed > 0) ctx.log(`Films with errors: ${movieFailed}`, 'warn');
  if (collectionFailed > 0) ctx.log(`Collections with errors: ${collectionFailed}`, 'warn');
  if (availabilityFailed > 0) ctx.log(`Missing films whose home release could not be checked: ${availabilityFailed}`, 'warn');
  for (const g of gaps.slice(0, 20)) {
    ctx.log(`  • ${g.collectionName}: ${g.title}${g.year ? ` (${g.year})` : ''} — TMDB ${g.tmdbRating ?? '—'}`);
  }
  if (gaps.length > 20) ctx.log(`  … and ${gaps.length - 20} more.`);
  ctx.log(`Wrote ${gapsFile}`);
  ctx.log('═════════════════════════════════════════════════════');

  // Fail the run if any lookup errored (per T416 item-loop convention): a film that could
  // not be looked up may belong to a collection nobody then checked.
  if (movieFailed > 0 || collectionFailed > 0 || availabilityFailed > 0) {
    throw new Error(`${movieFailed}/${withTmdb.length} film(s) and ${collectionFailed}/${collectionIds.size} collection(s) failed, and ${availabilityFailed} missing film(s) could not be checked for a home release — see logs above`);
  }
}
