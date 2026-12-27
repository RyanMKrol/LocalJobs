import { callService } from '../../../core/services.js';
import { fetchSectionMetadata, plexGet, type PlexAllResponse } from '../../../core/plex-client.js';
import type { JobContext } from '../../../engine/index.js';
import { buildMovieSnapshots } from '../../movies/movies.js';
import type { PlexMovieMeta } from '../../movies/types.js';
import { collectionCheckConfig } from '../config.js';
import type { Collection, LibraryFile } from '../types.js';

export interface PlexCollectionMeta { ratingKey?: string | number; title?: string; childCount?: number | string }
export interface PlexChildMeta { ratingKey?: string | number }

export interface ListOptions {
  now?: Date;
  /** Plex reads, injectable for tests. None is cached: a collection the owner just fixed must read as fixed. */
  films?: () => Promise<PlexMovieMeta[]>;
  collections?: () => Promise<PlexCollectionMeta[]>;
  children?: (ratingKey: string) => Promise<PlexChildMeta[]>;
}

const read = async <T>(path: string): Promise<T[]> =>
  (await callService('plex', () => plexGet<PlexAllResponse<T>>(path)))?.MediaContainer?.Metadata ?? [];

/** Read every film and every collection with its films. Read-only. */
export async function runList(ctx: JobContext, opts: ListOptions = {}): Promise<LibraryFile> {
  const section = collectionCheckConfig.movieSection;
  const getFilms = opts.films ?? (() => fetchSectionMetadata<PlexMovieMeta>(section, { query: '?includeGuids=1', cacheKey: null }));
  const getCollections = opts.collections ?? (() => read<PlexCollectionMeta>(`/library/sections/${section}/collections`));
  const getChildren = opts.children ?? ((key: string) => read<PlexChildMeta>(`/library/collections/${key}/children`));

  ctx.log(`plex-collections-list starting: Plex section ${section}`);
  ctx.progress(5, 'reading films');
  const films = buildMovieSnapshots(await getFilms()).map(({ ratingKey, title, year, tmdbId, directors }) => ({ ratingKey, title, year, tmdbId, directors }));
  // A real library and its collections never read as empty: that is Plex not answering properly.
  if (films.length === 0) throw new Error(`Plex section ${section} returned no films. Treating that as a failed read.`);
  ctx.log(`${films.length} film(s), ${films.filter((f) => f.tmdbId == null).length} without a TMDB id`);

  const found = await getCollections();
  if (found.length === 0) throw new Error(`Plex section ${section} returned no collections. Treating that as a failed read.`);
  const collections: Collection[] = [];
  for (const [i, c] of found.entries()) {
    const ratingKey = String(c.ratingKey ?? '');
    const title = c.title ?? '(untitled)';
    const members = (await getChildren(ratingKey)).map((m) => String(m.ratingKey));
    // A short answer would make films already in the collection look as if they were missing from it.
    if (c.childCount != null && members.length !== Number(c.childCount)) {
      throw new Error(`Plex says "${title}" holds ${c.childCount} film(s) but listed ${members.length}. Nothing was compared.`);
    }
    collections.push({ ratingKey, title, films: members });
    ctx.log(`${i + 1}/${found.length} ${title}: ${members.length} film(s)`);
    ctx.progress(10 + (90 * (i + 1)) / found.length, title);
  }
  return { generatedAt: (opts.now ?? new Date()).toISOString(), section, films, collections };
}
