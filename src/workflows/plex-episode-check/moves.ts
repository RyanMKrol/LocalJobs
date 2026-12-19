/**
 * Renaming the files of one season, all of them or none.
 *
 * A renumbering hands one file's name to another ("s06e06 - The Lover" is free only once
 * the file wrongly called that has moved on), so the order matters, and a swap needs a
 * temporary name. `orderMoves` works the order out up front. `runMoves` then does one
 * atomic rename at a time inside one folder: no bytes are copied, nothing is ever
 * overwritten, and nothing is ever deleted. If a step fails, the steps before it are
 * undone in reverse, so the folder is as it was.
 *
 * The list is saved to a record file BEFORE the first rename. That record is what the undo
 * script reads, and what `recover` uses after a crash to put a half-done season back.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReadFsSeam, WriteFsSeam } from '../plex-rename/lib.js';
import { performAtomicRenameMove } from '../plex-rename/move.js';
import { pathKey } from '../plex-rename/naming.js';

/** Not a media extension, so Plex can't pick a file up halfway through a swap. */
export const TEMP_SUFFIX = '.episode-check-temp';

export interface FileMove {
  from: string;
  to: string;
  bytes: number;
}

/**
 * started: renames under way, or a crash in the middle. done: all made. rolled-back: one failed and
 * the rest were put back, so it may be tried again. undone: reversed on purpose, never tried again.
 */
export type CorrectionStatus = 'started' | 'done' | 'rolled-back' | 'undone';

/** One corrected season, as saved in data/corrections. */
export interface CorrectionRecord {
  season: string;
  seasonKey: string;
  at: string;
  status: CorrectionStatus;
  /** The episode files themselves, Plex-side, for reading and for "never correct a file twice". */
  files: FileMove[];
  /** Every rename in the order it is made, as paths on this Mac, subtitles and temporary names included. */
  steps: FileMove[];
}

/**
 * Put the renames in an order in which no target is ever still in use. A name held by a file
 * that is not moving is an error: that file is not ours to touch. A swap goes through a
 * temporary name.
 */
export function orderMoves(moves: FileMove[], occupied: ReadonlySet<string>): FileMove[] {
  const targets = new Set<string>();
  const held = new Set([...occupied].map(pathKey));
  const leaving = new Set(moves.map((m) => pathKey(m.from)));
  for (const m of moves) {
    const t = pathKey(m.to);
    if (targets.has(t)) throw new Error(`two files would get the name ${m.to}`);
    if (held.has(t) && !leaving.has(t)) throw new Error(`the name is taken by a file that is staying: ${m.to}`);
    targets.add(t);
  }
  const steps: FileMove[] = [];
  let waiting = moves.filter((m) => m.from !== m.to);
  while (waiting.length > 0) {
    const inUse = new Set(waiting.map((m) => pathKey(m.from)));
    const free = waiting.filter((m) => !inUse.has(pathKey(m.to)));
    if (free.length > 0) {
      steps.push(...free);
      waiting = waiting.filter((m) => !free.includes(m));
      continue;
    }
    // Every remaining name is held by another file in the list: a swap. Park one to break it.
    const [first, ...rest] = waiting;
    const temp = `${first.to}${TEMP_SUFFIX}`;
    steps.push({ from: first.from, to: temp, bytes: first.bytes });
    waiting = [...rest, { from: temp, to: first.to, bytes: first.bytes }];
  }
  return steps;
}

export const reversed = (steps: FileMove[]): FileMove[] => [...steps].reverse().map((s) => ({ from: s.to, to: s.from, bytes: s.bytes }));

/** Make the renames in order. On a failure, undo the ones already made, then throw. */
export async function runMoves(fs: WriteFsSeam, steps: FileMove[], log: (m: string, level?: 'info' | 'warn' | 'error') => void): Promise<void> {
  let made = 0;
  try {
    for (const s of steps) {
      await performAtomicRenameMove(fs, { from: s.from, to: s.to, expectedBytes: s.bytes });
      made++;
      log(`    ${made}/${steps.length} ${base(s.from)} → ${base(s.to)}`);
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    log(`    ✗ step ${made + 1} failed: ${why}. Undoing the ${made} rename(s) already made.`, 'error');
    for (const s of reversed(steps.slice(0, made))) await performAtomicRenameMove(fs, { from: s.from, to: s.to, expectedBytes: s.bytes });
    throw new Error(`${why} (the ${made} rename(s) made before it were undone)`);
  }
}

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * How many of `steps` have been made, judged from the files themselves: the one count for
 * which every path in the list is present with the right size, or absent, as it should be.
 * Null when no count fits, which means something else has touched the folder. Two files of
 * exactly the same size can make two counts fit: then `expected` decides, if it is one of them.
 */
export async function stepsMade(fs: ReadFsSeam, steps: FileMove[], expected?: number): Promise<number | null> {
  const paths = [...new Set(steps.flatMap((s) => [s.from, s.to]))];
  const onDisk = new Map<string, number | null>();
  for (const p of paths) onDisk.set(p, (await fs.stat(p))?.size ?? null);
  const state = new Map<string, number | null>(paths.map((p) => [p, null]));
  const firstUse = new Set<string>();
  for (const s of steps) {
    if (!firstUse.has(s.from)) state.set(s.from, s.bytes);
    firstUse.add(s.from);
    firstUse.add(s.to);
  }
  const fits = () => paths.every((p) => state.get(p) === onDisk.get(p));
  const answers: number[] = fits() ? [0] : [];
  steps.forEach((s, i) => {
    state.set(s.from, null);
    state.set(s.to, s.bytes);
    if (fits()) answers.push(i + 1);
  });
  if (expected !== undefined && answers.includes(expected)) return expected;
  return answers.length === 1 ? answers[0] : null;
}

// ── The record files ───────────────────────────────────────────────────────────

/** Written whole, flushed to disk, then renamed into place: never half a record. */
export function saveRecord(path: string, record: CorrectionRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export function readRecords(dir: string): { path: string; record: CorrectionRecord }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ path: join(dir, f), record: JSON.parse(readFileSync(join(dir, f), 'utf8')) as CorrectionRecord }));
}

export function recordPath(dir: string, season: string, now: Date): string {
  const slug = season.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return join(dir, `${now.toISOString().replace(/[:.]/g, '-')}-${slug}.json`);
}

/** Reverse a correction. Refuses unless every file is where the record says it should be. */
export async function undoRecord(
  fs: WriteFsSeam,
  path: string,
  record: CorrectionRecord,
  log: (m: string, level?: 'info' | 'warn' | 'error') => void,
  status: 'undone' | 'rolled-back' = 'undone',
): Promise<number> {
  const made = await stepsMade(fs, record.steps, record.status === 'done' ? record.steps.length : undefined);
  if (made === null) throw new Error(`the files of ${record.season} are not where the record (${path}) says they should be. Nothing was changed. Look at the folder by hand`);
  await runMoves(fs, reversed(record.steps.slice(0, made)), log);
  saveRecord(path, { ...record, status });
  return made;
}
