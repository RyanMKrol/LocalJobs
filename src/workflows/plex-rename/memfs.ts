// TEST-ONLY in-memory WriteFsSeam — shared by move.test.ts and
// scripts/plex-rename-undo.test.ts (kept as a real module so both suites use
// one implementation; nothing in production imports it). Content-addressed by
// exact path string; "directories" exist implicitly wherever a deeper path
// does. Supports fault injection for the checksum-mismatch paths.
import { createHash } from 'node:crypto';
import type { FsDirEntry, FsStat, WriteFsSeam } from './lib.js';

export interface MemFsOptions {
  /** Corrupt the bytes actually written by copyStreamHashed (simulates a bad copy). */
  corruptCopies?: boolean;
  /** Per-file mtimes (ms); default OLD (0). */
  mtimes?: Record<string, number>;
  /** Volume free/total bytes reported for every path (default: effectively unlimited + empty). */
  freeBytes?: number;
  totalBytes?: number;
  /**
   * Resolve lookups by `pathKey` (NFC + case-folded) instead of exact string —
   * i.e. behave like the SMB shares this workflow actually writes to, where
   * `Foo.srt` and `foo.srt` are one file. Off by default so existing tests keep
   * their exact-string semantics; turn it on to exercise case-only renames.
   */
  caseInsensitive?: boolean;
}

export interface MemFs extends WriteFsSeam {
  files: Map<string, string>;
  /** Every mutating call, in order — for asserting operation ordering. */
  oplog: string[];
}

function sha(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

export function makeMemFs(initial: Record<string, string>, opts: MemFsOptions = {}): MemFs {
  const files = new Map(Object.entries(initial));
  const oplog: string[] = [];
  // Directories persist like on a real fs: seeded from every initial path's
  // ancestor chain, extended by mkdirp, removed only by rmdirIfEmpty — moving
  // the last file OUT of a dir leaves the (now empty) dir behind, exactly the
  // husk behaviour the empty-ancestor cleanup exists for.
  const dirs = new Set<string>();
  const addAncestors = (p: string) => {
    let cursor = p;
    while (cursor.includes('/') && cursor.lastIndexOf('/') > 0) {
      cursor = cursor.slice(0, cursor.lastIndexOf('/'));
      if (cursor) dirs.add(cursor);
    }
  };
  for (const f of files.keys()) addAncestors(f);
  // The lookup key for every path. Identity unless caseInsensitive is set, so
  // the exact-string behaviour every existing test relies on is unchanged.
  const key = (p: string) => (opts.caseInsensitive ? p.normalize('NFC').toLowerCase() : p);
  /** The stored path a lookup lands on — itself, unless a case-variant is what exists. */
  const resolveFile = (p: string) => {
    if (files.has(p) || !opts.caseInsensitive) return p;
    const k = key(p);
    for (const existing of files.keys()) if (key(existing) === k) return existing;
    return p;
  };
  /** Write at exactly `p`, replacing any case-variant already stored (as a real rename does). */
  const setFile = (p: string, content: string) => {
    const existing = resolveFile(p);
    if (existing !== p) files.delete(existing);
    files.set(p, content);
  };
  const isDir = (p: string) => {
    const k = key(p);
    for (const d of dirs) if (key(d) === k) return true;
    for (const f of files.keys()) if (key(f).startsWith(`${k}/`)) return true;
    return false;
  };

  return {
    files,
    oplog,
    async stat(path): Promise<FsStat | null> {
      const stored = resolveFile(path);
      const f = files.get(stored);
      if (f !== undefined) return { isFile: true, isDirectory: false, size: f.length, mtimeMs: opts.mtimes?.[stored] ?? 0 };
      if (isDir(path)) return { isFile: false, isDirectory: true, size: 0, mtimeMs: 0 };
      return null;
    },
    async readdir(path): Promise<FsDirEntry[] | null> {
      if (!isDir(path)) return null;
      const names = new Map<string, boolean>();
      const k = key(path);
      for (const f of files.keys()) {
        if (!key(f).startsWith(`${k}/`)) continue;
        const rest = f.slice(path.length + 1);
        names.set(rest.split('/')[0], rest.includes('/'));
      }
      return [...names.entries()].map(([name, dir]) => ({ name, isDir: dir }));
    },
    async readFile(path) {
      return files.get(resolveFile(path)) ?? null;
    },
    // A file with a NUL in its content stands for a download with holes.
    async sampleBlocks(path) {
      return { sampled: 1, empty: files.get(resolveFile(path))?.includes('\0') ? 1 : 0 };
    },
    async copyStreamHashed(src, dest) {
      oplog.push(`copy:${src}→${dest}`);
      const content = files.get(resolveFile(src));
      if (content === undefined) throw Object.assign(new Error(`ENOENT: ${src}`), { code: 'ENOENT' });
      if (files.has(resolveFile(dest))) throw Object.assign(new Error(`EEXIST: ${dest}`), { code: 'EEXIST' });
      files.set(dest, opts.corruptCopies ? `${content}#CORRUPT` : content);
      return { sha256: sha(content), bytes: content.length };
    },
    async hashFile(path) {
      const content = files.get(resolveFile(path));
      if (content === undefined) return null;
      return { sha256: sha(content), bytes: content.length };
    },
    async rename(from, to) {
      oplog.push(`rename:${from}→${to}`);
      const stored = resolveFile(from);
      const content = files.get(stored);
      if (content === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: 'ENOENT' });
      files.delete(stored);
      setFile(to, content);
    },
    async unlink(path) {
      oplog.push(`unlink:${path}`);
      if (!files.delete(resolveFile(path))) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    },
    async mkdirp(path) {
      oplog.push(`mkdirp:${path}`);
      dirs.add(path);
      addAncestors(path);
    },
    async writeFile(path, content) {
      oplog.push(`write:${path}`);
      setFile(path, content);
    },
    async volumeUsage() {
      const free = opts.freeBytes ?? Number.MAX_SAFE_INTEGER / 2;
      return { free, total: opts.totalBytes ?? Number.MAX_SAFE_INTEGER };
    },
    async rmdirIfEmpty(path) {
      oplog.push(`rmdir-if-empty:${path}`);
      if (files.has(resolveFile(path))) throw new Error(`not a directory: ${path}`);
      const k = key(path);
      const hasContent =
        [...files.keys()].some((f) => key(f).startsWith(`${k}/`)) || [...dirs].some((d) => key(d).startsWith(`${k}/`));
      if (hasContent) return 'not-empty';
      for (const d of dirs) {
        if (key(d) === k) {
          dirs.delete(d);
          return 'removed';
        }
      }
      return 'missing';
    },
  };
}
