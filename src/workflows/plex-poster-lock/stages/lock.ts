import { isIgnoredLibrary, lockPoster, readPosterLocks } from '../../../core/plex-posters.js';
import type { JobContext } from '../../../engine/index.js';
import { label } from '../../plex-posters/lib.js';
import { runList } from '../../plex-posters/stages/list.js';
import type { PosterItem } from '../../plex-posters/types.js';
import type { LockResult, LockedTitle } from '../contracts.js';

export interface LockOptions {
  maxPerRun: number;
  ignoredLibraries?: string[];
  /** Every title with whether its poster is locked. Injectable so tests need no Plex. */
  list?: (ctx: JobContext) => Promise<{ items: PosterItem[] }>;
  lock?: (item: PosterItem) => Promise<void>;
  readLocks?: (ratingKeys: string[]) => Promise<Map<string, boolean>>;
}

/**
 * Lock every unlocked poster in the looked-after libraries. The listing is the
 * poster backup's own (`runList`), so the two always agree on what is in the library.
 */
export async function runLock(ctx: JobContext, opts: LockOptions): Promise<LockResult> {
  const list = opts.list ?? runList;
  const lock = opts.lock ?? ((item: PosterItem) => lockPoster(item));
  const readLocks = opts.readLocks ?? ((keys: string[]) => readPosterLocks(keys));
  ctx.log(`plex-poster-lock starting: at most ${opts.maxPerRun} poster(s) may be locked in one run`);

  const all = (await list(ctx)).items;
  const items = all.filter((i) => i.thumb && !isIgnoredLibrary(i.sectionTitle, opts.ignoredLibraries));
  ctx.log(`${items.length} of ${all.length} title(s) have a poster and are in a looked-after library`);
  if (items.length === 0) throw new Error('No title with a poster was found in any looked-after library. Nothing was locked.');

  const unknown = items.filter((i) => i.locked == null);
  if (unknown.length > 0) {
    throw new Error(`Plex did not say whether ${unknown.length} poster(s) are locked (first: ${label(unknown[0])}). Nothing was locked.`);
  }
  const open = items.filter((i) => i.locked === false);
  if (open.length > opts.maxPerRun) {
    throw new Error(
      `${open.length} posters are not locked, more than the ${opts.maxPerRun} one run may lock. Nothing was locked. ` +
        'That many at once usually means Plex lost its locks (a rebuilt or restored database), and the posters showing now may be its defaults. ' +
        'Check them first, and restore with scripts/plex-posters-restore.ts if they are wrong. If they are right, raise PLEX_POSTER_LOCK_MAX for one run.',
    );
  }
  ctx.log(open.length === 0 ? 'Every poster is already locked' : `${open.length} poster(s) to lock`);

  const errors = new Map<string, string>();
  for (const [i, item] of open.entries()) {
    try {
      await lock(item);
      ctx.log(`  ${i + 1}/${open.length} sent: ${label(item)} (${item.sectionTitle})`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      errors.set(item.ratingKey, message);
      ctx.log(`  ${i + 1}/${open.length} FAILED ${label(item)}: ${message}`, 'error');
    }
  }

  // Plex can answer 200 and change nothing, so what counts is what it says afterwards.
  const after = open.length > 0 ? await readLocks(open.map((i) => i.ratingKey)) : new Map<string, boolean>();
  const locked: LockedTitle[] = [];
  const failed: LockResult['failed'] = [];
  for (const item of open) {
    const title = { label: label(item), library: item.sectionTitle, ratingKey: item.ratingKey };
    if (after.get(item.ratingKey) === true) locked.push(title);
    else failed.push({ ...title, error: errors.get(item.ratingKey) ?? 'Plex accepted the request but the poster is still not locked' });
  }
  for (const f of failed) ctx.log(`  not locked: ${f.label}: ${f.error}`, 'error');
  ctx.log(`plex-poster-lock complete: ${locked.length} locked, ${items.length - open.length} already were, ${failed.length} failed`, failed.length ? 'error' : 'info');
  ctx.progress(100, `${locked.length} locked`);
  return { checked: items.length, alreadyLocked: items.length - open.length, locked, failed };
}
