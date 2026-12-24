/**
 * Is this file still being downloaded?
 *
 * Downloads land straight in the library folders, and Plex lists them while they are still coming
 * in. Nothing about the file gives that away at first sight: the download app makes it at its full
 * size on the first day and fills it in, so its size is right (and equal to what Plex recorded)
 * from start to finish. Four signs are used, and any one of them is enough to leave the file alone:
 *
 *  1. A name download apps give unfinished files (`.!qB`, `.crdownload`, ...).
 *  2. Changed within the last PLEX_RENAME_MIN_AGE_DAYS days: the file or anything that moves with it.
 *  3. Either of those on another file of the same release folder. A season arrives as one download,
 *     and taking a finished episode out of it makes the app fetch that episode again.
 *  4. Holes: stretches the app has not filled in yet read back as nothing but zeros, which finished
 *     video never contains. This is the only sign of a download that stalled more than a week ago.
 *
 * `.<hash>.parts` files say nothing: the app keeps one for every download with a file left out,
 * finished or not (in December 2026 there were 59, some more than two years old).
 */
import type { ReadFsSeam } from './lib.js';
import { pathKey, posixBasename } from './naming.js';

const UNFINISHED_NAME = /\.(!qb|!ut|bc!|part|crdownload|aria2|downloading|incomplete)$/i;

/** A folder this library made or tagged. It is not a download's own folder, so sign 3 does not apply. */
const TAGGED_FOLDER = /\{(tvdb|tmdb|imdb)-[^}]+\}/i;

/** Files that Finder and the NAS rewrite whenever they like. */
const NOISE = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '@eadir']);

/** Blocks read per file for sign 4. With 1% of a file missing this finds it about half the time, with 5% nearly always. */
const HOLE_SAMPLES = 64;

export interface AgeRule {
  minAgeMs: number;
  /** Now, in ms. */
  now: number;
}

/** Signs 1 and 2 for one file. */
export function unfinishedSign(path: string, mtimeMs: number, rule: AgeRule): string | null {
  const name = posixBasename(path);
  if (UNFINISHED_NAME.test(name)) return `${name} has the name of an unfinished download`;
  const age = rule.now - mtimeMs;
  // Written this way round so that a date or a window that is not a number counts as recent.
  if (!(age >= rule.minAgeMs)) return `${name} was changed ${(age / 86_400_000).toFixed(1)} day(s) ago, it may still be downloading`;
  return null;
}

/** The folder a file was downloaded in, or null when it lies loose in the library or in a tagged folder. */
export function releaseFolder(file: string, libraryRoot: string): string | null {
  const root = libraryRoot.replace(/\/+$/, '');
  if (!pathKey(file).startsWith(`${pathKey(root)}/`)) return null;
  const below = file.slice(root.length + 1).split('/');
  if (below.length < 2 || below.some((part) => TAGGED_FOLDER.test(part))) return null;
  return `${root}/${below[0]}`;
}

/** Sign 3: the first unfinished file anywhere in the folder. */
export async function unfinishedInFolder(fs: ReadFsSeam, folder: string, rule: AgeRule): Promise<string | null> {
  for (const entry of (await fs.readdir(folder)) ?? []) {
    if (NOISE.has(entry.name.toLowerCase())) continue;
    const path = `${folder}/${entry.name}`;
    if (entry.isDir) {
      const inside = await unfinishedInFolder(fs, path, rule);
      if (inside) return inside;
      continue;
    }
    const st = await fs.stat(path);
    const sign = st && unfinishedSign(path, st.mtimeMs, rule);
    if (sign) return `another file of the same download is not finished: ${sign}`;
  }
  return null;
}

/** Sign 3 for many files: each folder is read once per `keepMs`, because every episode of a season asks about the same one. */
export function folderChecker(fs: ReadFsSeam, keepMs = 5 * 60_000): (folder: string, rule: AgeRule) => Promise<string | null> {
  const seen = new Map<string, { at: number; sign: string | null }>();
  return async (folder, rule) => {
    const known = seen.get(folder);
    if (known && rule.now - known.at < keepMs) return known.sign;
    const sign = await unfinishedInFolder(fs, folder, rule);
    seen.set(folder, { at: rule.now, sign });
    return sign;
  };
}

/** Sign 4. Reads about 4 MB, so it is asked last and only about a file that is about to be renamed. */
export async function holesIn(fs: ReadFsSeam, path: string): Promise<string | null> {
  const { sampled, empty } = await fs.sampleBlocks(path, HOLE_SAMPLES);
  return empty > 0 ? `${posixBasename(path)} has parts missing (${empty} of ${sampled} places read were empty), it is an unfinished download` : null;
}
