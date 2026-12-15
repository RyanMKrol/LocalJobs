/**
 * Reading and setting the LOCK on a Plex poster, and telling an uploaded poster
 * from one Plex found online. Shared by `plex-poster-backup` (reads only),
 * `plex-poster-lock` and `plex-rename` (which also lock).
 *
 * A lock is the `thumb` entry of an item's `Field` list. It belongs to the title,
 * not to the picture, so it stays on when the owner picks or uploads another
 * poster. What it does and does not protect against, as seen on a real library in
 * 2026-12:
 *   - a metadata refresh leaves a locked poster alone and can replace an unlocked one;
 *   - a RE-MATCH (Plex ties the title to another entry in its catalogue, so its
 *     guid changes) replaces the poster whether it is locked or not, and drops an
 *     uploaded image from the title's poster list, while the lock still reads as on.
 */
import { callService } from './services.js';
import { plexGet, plexPut } from './plex-client.js';

export type PosterGetter = <T>(path: string) => Promise<T>;
export type PosterPutter = (path: string, params: Record<string, string>) => Promise<void>;

const liveGet: PosterGetter = (path) => callService('plex', () => plexGet(path));
const livePut: PosterPutter = (path, params) => callService('plex', () => plexPut(path, params));

/** Plex's number for each kind of item that carries a poster the owner would choose. */
export const POSTER_TYPE_IDS: Record<string, number> = { movie: 1, show: 2, season: 3 };

/** How many items one lock request asks about. The ids travel in the URL, so it cannot be large. */
const LOCK_BATCH = 30;
const LOCK_CONCURRENCY = 3;

interface LockEntry { ratingKey?: string; type?: string; librarySectionID?: number | string; Field?: { name?: string; locked?: boolean }[] }
interface Listing<T> { MediaContainer?: { Metadata?: T[]; librarySectionID?: number | string } }

const hasPosterLock = (entry: LockEntry): boolean => (entry.Field ?? []).some((f) => f.name === 'thumb' && f.locked === true);

/**
 * Libraries whose posters the owner does not look after: still backed up, but
 * never alerted about and never locked. Comma-separated library names.
 */
export function ignoredPosterLibraries(): string[] {
  return (process.env.PLEX_POSTER_IGNORE_LIBRARIES ?? 'Downloadable Library').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}
export const isIgnoredLibrary = (title: string, ignored: string[] = ignoredPosterLibraries()): boolean => ignored.includes(title.trim().toLowerCase());

/**
 * Whether each item's poster is locked. A library listing leaves the locks out,
 * so this asks for the items themselves, a batch at a time (about 50 seconds for
 * 4,500 items). An item Plex did not answer for is missing from the result: the
 * caller must treat that as "unknown", never as "not locked". `onError` is told
 * about a batch that failed; without it the failure is thrown.
 */
export async function readPosterLocks(
  ratingKeys: string[],
  opts: { get?: PosterGetter; onError?: (error: Error, keys: string[]) => void; onProgress?: (done: number) => void } = {},
): Promise<Map<string, boolean>> {
  const get = opts.get ?? liveGet;
  const locks = new Map<string, boolean>();
  const batches: string[][] = [];
  for (let i = 0; i < ratingKeys.length; i += LOCK_BATCH) batches.push(ratingKeys.slice(i, i + LOCK_BATCH));
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < batches.length) {
      const keys = batches[next++];
      try {
        const resp = await get<Listing<LockEntry>>(`/library/metadata/${keys.join(',')}`);
        for (const entry of resp?.MediaContainer?.Metadata ?? []) if (entry.ratingKey) locks.set(String(entry.ratingKey), hasPosterLock(entry));
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        if (!opts.onError) throw error;
        opts.onError(error, keys);
      }
      done += keys.length;
      opts.onProgress?.(done);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOCK_CONCURRENCY, batches.length) }, worker));
  return locks;
}

/** Plex's name for the poster an item is showing (`upload://posters/<sha1>`, `metadata://posters/…`), null when none is selected. */
export async function selectedPosterKey(ratingKey: string, get: PosterGetter = liveGet): Promise<string | null> {
  const resp = await get<Listing<{ ratingKey?: string; selected?: boolean }>>(`/library/metadata/${ratingKey}/posters`);
  const selected = (resp?.MediaContainer?.Metadata ?? []).find((p) => p.selected === true);
  return selected?.ratingKey ? String(selected.ratingKey) : null;
}

/** Lock one film, show or season's poster. Changes the lock and nothing else. */
export async function lockPoster(item: { ratingKey: string; type: string; sectionId: string }, put: PosterPutter = livePut): Promise<void> {
  const type = POSTER_TYPE_IDS[item.type];
  // Without a type, an id and a section, this request would lock the whole library.
  if (!type || !/^\d+$/.test(item.ratingKey) || !/^\d+$/.test(item.sectionId)) {
    throw new Error(`cannot lock a poster without a known kind, id and library (${item.type}, ${item.ratingKey}, ${item.sectionId})`);
  }
  await put(`/library/sections/${item.sectionId}/all`, { type: String(type), id: item.ratingKey, 'thumb.locked': '1' });
}

/**
 * Lock the poster of an item known only by its ratingKey. Returns false, changing
 * nothing, for a kind that carries no chosen poster (an episode).
 */
export async function lockPosterByKey(ratingKey: string, deps: { get?: PosterGetter; put?: PosterPutter } = {}): Promise<boolean> {
  const resp = await (deps.get ?? liveGet)<Listing<LockEntry>>(`/library/metadata/${ratingKey}`);
  const entry = resp?.MediaContainer?.Metadata?.[0];
  if (!entry) throw new Error(`Plex has no item ${ratingKey}`);
  if (!entry.type || !POSTER_TYPE_IDS[entry.type]) return false;
  if (hasPosterLock(entry)) return true;
  await lockPoster({ ratingKey, type: entry.type, sectionId: String(entry.librarySectionID ?? resp?.MediaContainer?.librarySectionID ?? '') }, deps.put);
  return true;
}
