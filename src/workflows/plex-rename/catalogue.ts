/**
 * TMDB's current episode list for one season, for the identity checks (identity.ts).
 * Read through the shared `tmdb` service (rate limit and 22-hour cache), one call per
 * season, and only for seasons that have a file waiting to be renamed.
 */
import { tmdbGet } from '../../core/plex-client.js';
import { callService } from '../../core/services.js';
import type { CatalogueEpisode } from './identity.js';

interface TmdbSeason {
  episodes?: { episode_number: number; name?: string; runtime?: number | null }[];
}

export type SeasonFetcher = (tmdbId: number, season: number) => Promise<CatalogueEpisode[]>;

export const fetchCatalogueSeason: SeasonFetcher = async (tmdbId, season) => {
  const path = `/tv/${tmdbId}/season/${season}`;
  let data: TmdbSeason;
  try {
    data = await callService('tmdb', () => tmdbGet<TmdbSeason>(path), { cacheKey: `tmdb:${path}` });
  } catch (err) {
    // "TMDB has no such season" is an answer (it files some later seasons inside season 1). Anything else is not.
    if (err instanceof Error && /^TMDB HTTP 404\b/.test(err.message)) return [];
    throw err;
  }
  return (data.episodes ?? []).map((e) => ({
    season,
    episode: e.episode_number,
    title: e.name ?? '',
    minutes: e.runtime ?? undefined,
  }));
};
