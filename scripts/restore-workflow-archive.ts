// Manual: put back what "Clear output data" archived.
//
// WHY: the dashboard's "Clear output data" (and the bulk reset) no longer deletes a
// workflow's output files or its ledger. It moves everything in `data/out` to
// `data/archive/<stamp>/out` and writes the ledger rows it is about to delete to
// `data/archive/<stamp>/ledger.json`. To the workflow the output is gone, so the
// next run starts from nothing. This script is the way back.
//
// WHAT IT DOES: copies each archived file back into `data/out` and inserts each
// archived ledger row. It only ever ADDS. A file that exists in `data/out` now is
// left as it is, and so is a ledger row that exists now, so anything a run has
// produced since the reset wins. The archive folder itself is never changed or
// removed, so the same restore can be run again.
//
// It does not put back run history or logs (a reset deletes those for good).
//
// IDEMPOTENT: a second run finds every file and row already there.
//
// Dry run by default. Run from the main checkout (a worktree has its own, empty database):
//   ls src/workflows/<workflow>/data/archive                                  # the archives there are
//   npx tsx scripts/restore-workflow-archive.ts <archive folder>              # what would come back
//   npx tsx scripts/restore-workflow-archive.ts <archive folder> --apply      # bring it back
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { getWorkItem, hasActiveWorkflowRun, restoreLedgerRows, type ArchivedLedgerRow } from '../src/db/store.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const target = args.find((a) => !a.startsWith('--'));
if (!target) {
  console.error('usage: npx tsx scripts/restore-workflow-archive.ts <archive folder> [--apply]');
  process.exit(2);
}
const archiveDir = resolve(target);
const manifestPath = join(archiveDir, 'manifest.json');
if (!existsSync(manifestPath) || basename(dirname(archiveDir)) !== 'archive' || basename(dirname(dirname(archiveDir))) !== 'data') {
  console.error(`${archiveDir} is not an archive folder (expected <workflow>/data/archive/<stamp> with a manifest.json in it)`);
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { workflow: string; archivedAt: string; ledgerRows: number };
const outDir = join(dirname(dirname(archiveDir)), 'out');

console.log(`── restore-workflow-archive (${apply ? 'APPLY' : 'dry run, pass --apply to restore'}) ──\n`);
console.log(`workflow: ${manifest.workflow}, archived ${manifest.archivedAt}`);
if (hasActiveWorkflowRun(manifest.workflow)) {
  console.error(`\n"${manifest.workflow}" has a run in progress. Wait for it to finish, then run this again.`);
  process.exit(1);
}

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full, base) : [relative(base, full)];
  });
}

const files = filesUnder(join(archiveDir, 'out'));
const missingFiles = files.filter((f) => !existsSync(join(outDir, f)));
console.log(`\nfiles: ${files.length} archived, ${files.length - missingFiles.length} already in data/out (left alone), ${missingFiles.length} to bring back`);

const ledgerPath = join(archiveDir, 'ledger.json');
const rows = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) as ArchivedLedgerRow[] : [];
const missingRows = rows.filter((r) => !getWorkItem(r.job_name, r.item_key));
console.log(`ledger: ${rows.length} archived row(s), ${rows.length - missingRows.length} already in the ledger (left alone), ${missingRows.length} to bring back`);

if (!apply) {
  console.log('\nnothing restored.');
} else {
  for (const f of missingFiles) {
    mkdirSync(dirname(join(outDir, f)), { recursive: true });
    cpSync(join(archiveDir, 'out', f), join(outDir, f));
  }
  const inserted = restoreLedgerRows(missingRows);
  console.log(`\nrestored ${missingFiles.length} file(s) and ${inserted} ledger row(s). The archive folder is unchanged.`);
}
