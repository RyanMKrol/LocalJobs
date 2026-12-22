/**
 * TMDB's current episode list for one season, for the identity checks (identity.ts), and its other
 * orders ("episode groups") for the shows Plex numbers by one of those.
 * Read through the shared `tmdb` service (rate limit and 22-hour cache), one call per
 * season, and only for seasons that have a file waiting to be renamed.
 */
import { plexGet, tmdbGet } from '../../core/plex-client.js';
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

// ── Other episode orders ───────────────────────────────────────────────────────
//
// TMDB keeps more than one order for many shows (as broadcast, DVD, by season). Plex offers them
// per show under Edit > Advanced > Episode ordering, as the setting `showOrdering`.

/** One entry of an order: its number there, and which broadcast episode it is ("1x11"). */
export interface OrderEntry extends CatalogueEpisode {
  aired: string;
}

export interface EpisodeOrder {
  /** TMDB's id of the episode group. */
  id: string;
  name: string;
  entries: OrderEntry[];
}

/** What Plex calls a TMDB order in a show's `showOrdering` setting. */
const PLEX_ORDER = 'tmdbGroup-';
export const plexOrderValue = (id: string) => `${PLEX_ORDER}${id}`;

interface TmdbGroup {
  id: string;
  name: string;
  groups?: { order: number; episodes?: { order: number; name?: string; runtime?: number | null; season_number: number; episode_number: number }[] }[];
}

export function toEpisodeOrder(g: TmdbGroup): EpisodeOrder {
  return {
    id: g.id,
    name: g.name,
    entries: (g.groups ?? []).flatMap((s) =>
      (s.episodes ?? []).map((e) => ({
        season: s.order,
        episode: e.order + 1,
        title: e.name ?? '',
        minutes: e.runtime ?? undefined,
        aired: `${e.season_number}x${e.episode_number}`,
      })),
    ),
  };
}

/** `language` ('ja-JP') asks for the titles in that language. Without it TMDB answers in English. */
export type OrderFetcher = (id: string, language?: string) => Promise<EpisodeOrder>;

export const fetchEpisodeOrder: OrderFetcher = async (id, language) => {
  const path = `/tv/episode_group/${id}${language ? `?language=${encodeURIComponent(language)}` : ''}`;
  return toEpisodeOrder(await callService('tmdb', () => tmdbGet<TmdbGroup>(path), { cacheKey: `tmdb:${path}` }));
};

/** How Plex numbers one show: '' is the library's own setting, and `offers` is what its menu lists. */
export interface ShowOrdering {
  value: string;
  offers: { value: string; name: string }[];
  /** The show's own metadata language ('ja-JP'), when it has one: Plex then shows its titles in that language. */
  language?: string;
}

export type OrderingReader = (showKeys: string[]) => Promise<Map<string, ShowOrdering>>;

interface PrefEntry {
  ratingKey?: string;
  Preferences?: { Setting?: { id?: string; value?: unknown; enumValues?: string }[] };
}

export function parseOrdering(entry: PrefEntry): ShowOrdering | null {
  const setting = entry.Preferences?.Setting?.find((s) => s.id === 'showOrdering');
  if (!setting) return null;
  const offers = (setting.enumValues ?? '').split('|').filter(Boolean).map((o) => {
    const at = o.indexOf(':');
    return { value: at < 0 ? o : o.slice(0, at), name: at < 0 ? '' : o.slice(at + 1) };
  });
  const language = String(entry.Preferences?.Setting?.find((s) => s.id === 'languageOverride')?.value ?? '');
  return { value: String(setting.value ?? ''), offers, ...(language ? { language } : {}) };
}

const ORDERING_BATCH = 40;

/** Read the ordering of many shows, 40 per request. A show Plex did not answer for is missing from the result. */
export const fetchShowOrderings: OrderingReader = async (showKeys) => {
  const out = new Map<string, ShowOrdering>();
  for (let i = 0; i < showKeys.length; i += ORDERING_BATCH) {
    const keys = showKeys.slice(i, i + ORDERING_BATCH);
    const resp = await callService('plex', () => plexGet<{ MediaContainer?: { Metadata?: PrefEntry[] } }>(`/library/metadata/${keys.join(',')}?includePreferences=1`));
    for (const entry of resp?.MediaContainer?.Metadata ?? []) {
      const ordering = parseOrdering(entry);
      if (entry.ratingKey && ordering) out.set(String(entry.ratingKey), ordering);
    }
  }
  return out;
};

/**
 * The season lists that describe a show the way Plex numbers it. A show with an order of its own is
 * read from that order: TMDB's broadcast list would say its files are wrong. For an order that is not
 * TMDB's there is no list to compare with (null).
 */
export function seasonReader(ordering: ShowOrdering | undefined, tmdbId: number, fetchSeason: SeasonFetcher, fetchOrder: OrderFetcher): (season: number) => Promise<CatalogueEpisode[] | null> {
  const value = ordering?.value ?? '';
  if (value === '' || value === 'tmdbAiring') return (season) => fetchSeason(tmdbId, season);
  if (!value.startsWith(PLEX_ORDER)) return async () => null;
  let order: Promise<EpisodeOrder> | undefined;
  return async (season) => (await (order ??= fetchOrder(value.slice(PLEX_ORDER.length)))).entries.filter((e) => e.season === season);
}

/** Has somebody (or plex-episode-check) given this show an order of its own? */
export const hasOwnOrder = (ordering: ShowOrdering | undefined): boolean => !!ordering && ordering.value !== '' && ordering.value !== 'tmdbAiring';
