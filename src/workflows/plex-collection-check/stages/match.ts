import { tmdbGet } from '../../../core/plex-client.js';
import { callService } from '../../../core/services.js';
import type { JobContext } from '../../../engine/index.js';
import { findSuggestions, unmatchedRules } from '../match.js';
import { COLLECTION_RULES, type CollectionRule } from '../rules.js';
import type { LibraryFile, SuggestionsFile, TmdbFilm } from '../types.js';

export interface MatchOptions {
  now?: Date;
  rules?: Record<string, CollectionRule>;
  /** One film from TMDB, injectable for tests. */
  fetchFilm?: (tmdbId: number) => Promise<TmdbFilm>;
}

// The same call and cache key as missing-movies' franchise-gaps, which ran half an hour earlier.
const fromTmdb = (id: number) => callService('tmdb', () => tmdbGet<TmdbFilm>(`/movie/${id}`), { cacheKey: `tmdb:/movie/${id}` });

/**
 * Look every film up on TMDB and work out which belong in a collection they are not in.
 * A film TMDB no longer has (404) is matched by title and director only. Any other failed
 * lookup fails the stage at the end: a film left out would be a suggestion quietly lost.
 */
export async function runMatch(ctx: JobContext, library: LibraryFile, opts: MatchOptions = {}): Promise<SuggestionsFile> {
  const rules = opts.rules ?? COLLECTION_RULES;
  const fetchFilm = opts.fetchFilm ?? fromTmdb;
  const withId = library.films.filter((f) => f.tmdbId != null);
  const unknown = library.films.filter((f) => f.tmdbId == null).map((f) => f.title);
  ctx.log(`plex-collections-match starting: ${library.films.length} film(s), ${library.collections.length} collection(s)`);
  for (const title of unknown) ctx.log(`  no TMDB id, not checked: ${title}`, 'warn');

  const tmdb = new Map<number, TmdbFilm>();
  const failed: string[] = [];
  for (const [i, f] of withId.entries()) {
    try {
      tmdb.set(f.tmdbId!, await fetchFilm(f.tmdbId!));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/^TMDB HTTP 404\b/.test(message)) {
        unknown.push(f.title);
        ctx.log(`  TMDB has no film ${f.tmdbId}: ${f.title}`, 'warn');
      } else {
        failed.push(f.title);
        ctx.log(`  lookup failed for ${f.title}: ${message}`, 'error');
        // TMDB being down fails every film. Stop early and let the retry pick it up.
        if (failed.length >= 20) break;
      }
    }
    if ((i + 1) % 100 === 0 || i + 1 === withId.length) {
      ctx.log(`${i + 1}/${withId.length} looked up`);
      ctx.progress((95 * (i + 1)) / withId.length, `${i + 1}/${withId.length} films`);
    }
  }
  if (failed.length > 0) throw new Error(`${failed.length} film(s) could not be looked up on TMDB (first: ${failed[0]}). Nothing was compared.`);

  const skipped = library.collections.filter((c) => rules[c.title]?.handPicked).map((c) => c.title);
  if (skipped.length > 0) ctx.log(`Chosen by hand, so not checked: ${skipped.join(', ')}`);
  const stale = unmatchedRules(library, rules);
  for (const name of stale) ctx.log(`rules.ts names "${name}", and no collection has that name now`, 'warn');

  const suggestions = findSuggestions(library, tmdb, rules);
  for (const s of suggestions) ctx.log(`  ${s.collection} <- ${s.title}${s.year ? ` (${s.year})` : ''}: ${s.reason}`);
  ctx.log(suggestions.length === 0 ? 'Every collection is up to date' : `${suggestions.length} suggestion(s)`);
  return {
    generatedAt: (opts.now ?? new Date()).toISOString(),
    collectionsChecked: library.collections.length - skipped.length,
    filmsChecked: tmdb.size,
    filmsWithoutTmdb: unknown,
    suggestions,
    unmatchedRules: stale,
  };
}
