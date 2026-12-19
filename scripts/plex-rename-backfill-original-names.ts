// Fills plex-rename's permanent record of original names (src/workflows/plex-rename/data/original-names.ndjson)
// from the apply ledger, for the files that were renamed before the record existed. Run once, by hand.
//
//   npx tsx scripts/plex-rename-backfill-original-names.ts            shows what it would add
//   npx tsx scripts/plex-rename-backfill-original-names.ts --apply    adds it
//
// Reads the ledger, only ever appends to that one file, and touches no media file. Safe to run again:
// moves that are already in the record are skipped.
import { plexRenameConfig } from '../src/workflows/plex-rename/config.js';
import { appendOriginalName, readOriginalNames, type MoveRecord } from '../src/workflows/plex-rename/original-names.js';
import { ledgerSuccessRows } from '../src/workflows/plex-rename/stages/ledger.js';
import type { ApplyDetail } from '../src/workflows/plex-rename/types.js';

const apply = process.argv.includes('--apply');
const file = plexRenameConfig.originalNamesFile;
const keyOf = (r: MoveRecord) => `${r.from}\n${r.to}\n${r.bytes}`;
const known = new Set(readOriginalNames(file).map(keyOf));
const moves = ledgerSuccessRows('plex-rename-apply')
  .map((r) => r.detail as ApplyDetail)
  .filter((d) => d?.from && d.to && d.bytes)
  .map((d) => ({ at: d.appliedAt, from: d.from, to: d.to, bytes: d.bytes }))
  .sort((a, b) => (a.at < b.at ? -1 : 1));
const missing = moves.filter((m) => !known.has(keyOf(m)));

console.log(`${moves.length} move(s) in the ledger, ${known.size} already in ${file}, ${missing.length} to add.`);
if (!apply) {
  console.log('Nothing written. Add --apply to write them.');
} else {
  for (const m of missing) appendOriginalName(file, m);
  console.log(`Added ${missing.length}. The record now holds ${readOriginalNames(file).length} move(s).`);
}
