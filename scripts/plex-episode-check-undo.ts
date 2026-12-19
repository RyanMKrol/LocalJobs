// Puts one season corrected by plex-episode-check back as it was. Manual, never scheduled.
//
//   npx tsx scripts/plex-episode-check-undo.ts                     lists the corrections on record
//   npx tsx scripts/plex-episode-check-undo.ts <record>            shows the renames it would reverse
//   npx tsx scripts/plex-episode-check-undo.ts <record> --apply    reverses them
//
// <record> is a file in src/workflows/plex-episode-check/data/corrections (the name is enough).
// Refuses unless every file is exactly where the record says. An undone season is never
// corrected automatically again: the next check lists it as needing a person.
import { basename } from 'node:path';
import { episodeCheckConfig } from '../src/workflows/plex-episode-check/config.js';
import { readRecords, reversed, stepsMade, undoRecord } from '../src/workflows/plex-episode-check/moves.js';
import { realWriteFs } from '../src/workflows/plex-rename/lib.js';

const args = process.argv.slice(2);
const wanted = args.find((a) => !a.startsWith('--'));
const records = readRecords(episodeCheckConfig.correctionsDir);
const name = (p: string) => p.slice(p.lastIndexOf('/') + 1);

if (!wanted) {
  console.log(records.length === 0 ? 'No corrections on record.' : records.map((r) => `${basename(r.path)}  ${r.record.season}  ${r.record.files.length} file(s)  ${r.record.status}`).join('\n'));
} else {
  const found = records.find((r) => basename(r.path) === basename(wanted));
  if (!found) throw new Error(`No such record: ${wanted}`);
  const { path, record } = found;
  const made = await stepsMade(realWriteFs, record.steps, record.status === 'done' ? record.steps.length : undefined);
  if (made === null) throw new Error(`The files of ${record.season} are not where the record says they should be. Nothing was changed.`);
  if (made === 0) {
    console.log(`${record.season} is already as it was before the correction.`);
  } else if (!args.includes('--apply')) {
    for (const s of reversed(record.steps.slice(0, made))) console.log(`${name(s.from)}\n  → ${name(s.to)}`);
    console.log(`\n${made} rename(s). Nothing changed. Add --apply to make them.`);
  } else {
    await undoRecord(realWriteFs, path, record, (m) => console.log(m));
    console.log(`\n${record.season} is back as it was. Scan the TV library in Plex to see it.`);
  }
}
