// Is a film or a TV season out to watch at home, in any country? Pure checks on TMDB answers.

/** The country entries of TMDB's `watch/providers` (the data comes from JustWatch). */
export interface TmdbWatchProviders {
  results?: Record<string, {
    flatrate?: unknown[];
    free?: unknown[];
    ads?: unknown[];
    rent?: unknown[];
    buy?: unknown[];
  }>;
}

/** TMDB `release_dates`: every dated release of a film, by country. */
export interface TmdbReleaseDates {
  results?: { iso_3166_1?: string; release_dates?: { type?: number; release_date?: string }[] }[];
}

/** TMDB release types that mean "at home": 4 digital, 5 physical (DVD, Blu-ray), 6 TV.
 *  The others are 1 premiere, 2 limited cinema release and 3 cinema release. */
const HOME_RELEASE_TYPES = new Set([4, 5, 6]);

/** The earliest digital, disc or TV release in any country, as YYYY-MM-DD, or null if TMDB has none. */
export function firstHomeRelease(dates: TmdbReleaseDates | undefined): string | null {
  let first: string | null = null;
  for (const country of dates?.results ?? []) {
    for (const r of country.release_dates ?? []) {
      if (!r.release_date || !HOME_RELEASE_TYPES.has(r.type ?? 0)) continue;
      const day = r.release_date.slice(0, 10);
      if (first === null || day < first) first = day;
    }
  }
  return first;
}

/** Can it be streamed or rented in any country? */
export function isStreamingOrRentable(providers: TmdbWatchProviders | undefined): boolean {
  return Object.values(providers?.results ?? {}).some((c) =>
    [c.flatrate, c.free, c.ads, c.rent].some((list) => (list?.length ?? 0) > 0));
}

/** Can it be bought from an online store in any country? For a film this can be a pre-order. */
export function isOnSale(providers: TmdbWatchProviders | undefined): boolean {
  return Object.values(providers?.results ?? {}).some((c) => (c.buy?.length ?? 0) > 0);
}

/** How long after its release a film counts as out at home when TMDB has no home release for it. */
const ASSUMED_OUT_AFTER_YEARS = 2;

/** What `/movie/{id}` says about a film's release, with `release_dates` and `watch/providers` appended. */
export interface TmdbFilmRelease {
  /** Released, Planned, In Production, Post Production, Rumored or Canceled. */
  status?: string;
  release_date?: string | null;
  release_dates?: TmdbReleaseDates;
  'watch/providers'?: TmdbWatchProviders;
}

/**
 * Is a film out at home? Yes with a digital, disc or TV release dated today or earlier in any
 * country, or a service that streams or rents it. The second test matters for older films, whose
 * home release dates TMDB often lacks. A film that is only on sale does not count: stores list
 * films still in cinemas as pre-orders.
 *
 * With neither, and no home release date still to come, a film that came out more than two years
 * ago is assumed to be out: TMDB has no home release data for some old films that are on disc. Its
 * status must be Released, because an announced film can keep an old date it never met.
 */
export function isFilmOutAtHome(film: TmdbFilmRelease, now: Date): boolean {
  const first = firstHomeRelease(film.release_dates);
  if (first !== null && first <= now.toISOString().slice(0, 10)) return true;
  if (isStreamingOrRentable(film['watch/providers'])) return true;
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - ASSUMED_OUT_AFTER_YEARS);
  return first === null && film.status === 'Released' && !!film.release_date &&
    film.release_date < cutoff.toISOString().slice(0, 10);
}

/**
 * Is a fully aired TV season out at home? Yes when a service in any country streams, rents or
 * sells it. On sale counts here, because every episode has aired and so it is not a pre-order.
 * TMDB holds no disc releases for TV, so a season that only came out on DVD is not seen.
 */
export function isSeasonOutAtHome(providers: TmdbWatchProviders | undefined): boolean {
  return isStreamingOrRentable(providers) || isOnSale(providers);
}
