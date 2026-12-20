/**
 * What each file was called before plex-rename first touched it.
 *
 * Once a file is renamed, its name only repeats Plex's belief, so the original name is
 * the one piece of independent evidence about what the file really is (see identity.ts).
 * The apply ledger and the journal both hold it, but the dashboard's "Clear output data"
 * empties both. So apply also appends every move to `data/original-names.ndjson`, which
 * sits OUTSIDE data/out and is never cleared. Append-only, one JSON object per line.
 *
 * Files are recognised by path AND exact size. The path alone is not enough: renumbering
 * a season hands one file's old name to its neighbour ("s06e06 - The Lover.mkv" was the
 * file holding Mafia one day and The Lover the next).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathKey } from './naming.js';

export interface MoveRecord {
  from: string; // Plex-side path before the move
  to: string; // Plex-side path after the move
  bytes: number;
}

const keyOf = (path: string, bytes: number) => `${pathKey(path)}|${bytes}`;

/** Build "current path + size → first known path" from every recorded move. Later records win for the same file. */
export function originalPathResolver(records: Iterable<MoveRecord>): (path: string, bytes: number | undefined) => string {
  const cameFrom = new Map<string, string>();
  for (const r of records) {
    if (!r?.from || !r.to || !r.bytes) continue;
    // Only the capitals changed ("I'm With the Band" to "I'm with the Band"): both names are one key here,
    // so keeping the record would replace the one that leads back to the arrival name (153 files, 2026-12-20).
    if (pathKey(r.from) === pathKey(r.to)) continue;
    cameFrom.set(keyOf(r.to, r.bytes), r.from);
  }
  return (path, bytes) => {
    if (!bytes) return path;
    const seen = new Set<string>();
    let current = path;
    for (;;) {
      const k = keyOf(current, bytes);
      const previous = cameFrom.get(k);
      if (previous === undefined || seen.has(k)) return current;
      seen.add(k);
      current = previous;
    }
  };
}

/** Read the permanent record. A torn or foreign line is ignored, a missing file is simply no records yet. */
export function readOriginalNames(file: string): MoveRecord[] {
  if (!existsSync(file)) return [];
  const out: MoveRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as MoveRecord;
      if (typeof r.from === 'string' && typeof r.to === 'string' && typeof r.bytes === 'number') out.push(r);
    } catch {
      /* a torn last line after a crash */
    }
  }
  return out;
}

export function appendOriginalName(file: string, record: MoveRecord & { at: string }): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}
