// Deciding which films belong in which collection. Pure, so it can be tested without Plex or TMDB.
import type { CollectionRule } from './rules.js';
import type { Film, LibraryFile, Suggestion, TmdbFilm } from './types.js';

/** Lower case, words only, without a leading "the", so "The Matrix" and "Matrix Reloaded" line up. */
export function words(title: string): string {
  return title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, '');
}

/** Whole words only: "Saw" starts "Saw X" and does not start "Sawdust". */
function startsWith(title: string, start: string): boolean {
  const s = words(start);
  return s !== '' && `${words(title)} `.startsWith(`${s} `);
}

function list(names: string[]): string {
  return names.length <= 2 ? names.join(' and ') : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * Every film that looks like it belongs in a collection it is not in. A film can belong for
 * several reasons; the first that holds is given:
 *
 * 1. Its TMDB series: at least two other films of that series are in the collection, and they are
 *    at least half of the ones owned. Two, so that a director's collection holding one film of a
 *    series does not pull in the rest of it.
 * 2. Its title starts with the collection's name (or with the rule's `titleStartsWith`).
 * 3. The rule's company made it, or the rule's director directed it.
 */
export function findSuggestions(
  library: Pick<LibraryFile, 'films' | 'collections'>,
  tmdb: ReadonlyMap<number, TmdbFilm>,
  rules: Record<string, CollectionRule>,
): Suggestion[] {
  const seriesOf = (f: Film) => (f.tmdbId == null ? null : tmdb.get(f.tmdbId)?.belongs_to_collection ?? null);
  const bySeries = new Map<number, Film[]>();
  for (const f of library.films) {
    const s = seriesOf(f);
    if (s) bySeries.set(s.id, [...(bySeries.get(s.id) ?? []), f]);
  }

  const out: Suggestion[] = [];
  for (const c of library.collections) {
    const rule = rules[c.title] ?? {};
    if (rule.handPicked) continue;
    const inside = new Set(c.films);
    for (const f of library.films) {
      // Without a TMDB id there is nothing stable to remember it by, and the match may be wrong anyway.
      if (f.tmdbId == null || inside.has(f.ratingKey) || rule.except?.includes(f.tmdbId)) continue;
      const reason = why(f);
      if (reason) out.push({ collectionKey: c.ratingKey, collection: c.title, tmdbId: f.tmdbId, title: f.title, year: f.year, reason });
    }

    function why(f: Film): string | null {
      const series = seriesOf(f);
      if (series) {
        const others = bySeries.get(series.id)!.filter((x) => x.ratingKey !== f.ratingKey);
        const here = others.filter((x) => inside.has(x.ratingKey));
        if (here.length >= 2 && here.length * 2 >= others.length) return `same series as ${list(here.map((x) => x.title))}`;
      }
      const start = [c.title, rule.titleStartsWith].find((s) => s && startsWith(f.title, s));
      if (start) return `its title starts with "${start}"`;
      if (rule.company && tmdb.get(f.tmdbId!)?.production_companies?.some((p) => p.id === rule.company!.id)) return `made by ${rule.company.name}`;
      if (rule.director && f.directors.includes(rule.director)) return `directed by ${rule.director}`;
      return null;
    }
  }
  return out.sort((a, b) => a.collection.localeCompare(b.collection) || (a.year ?? 0) - (b.year ?? 0) || a.title.localeCompare(b.title));
}

/** Rules whose collection is not in Plex, so they silently do nothing. */
export function unmatchedRules(library: Pick<LibraryFile, 'collections'>, rules: Record<string, CollectionRule>): string[] {
  const names = new Set(library.collections.map((c) => c.title));
  return Object.keys(rules).filter((name) => !names.has(name));
}
