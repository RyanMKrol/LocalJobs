// One-off admin cleanup: remove the retired `stocks-sync` and `stock-digest`
// workflows, their nine jobs, and the four services only they used
// (`trading212`, `trading212-instruments`, `finnhub`, `openfigi`) from data/jobs.db.
//
// WHY: the owner retired both workflows on 2026-12-19 and their code was deleted.
// The daemon's sync only adds and updates definitions, so without this their rows
// stay listed on the dashboard's Workflows and Services pages for ever.
//
// It removes the definitions, every run and log line, the ledgers, the service
// meters and the cached API responses. It does not touch any file: the workflows'
// `data/` folders are moved aside by hand.
//
// IDEMPOTENT: a second run reports zero rows for everything. Local SQLite only.
//
// Dry run by default. Run from the main checkout (a worktree has its own, empty database):
//   npx tsx scripts/cleanup-stocks.ts            # report what would go
//   npx tsx scripts/cleanup-stocks.ts --apply    # delete it
import { deleteJobCompletely, deleteServiceCompletely, deleteWorkflowCompletely, ledgerSize } from '../src/db/store.js';

const WORKFLOWS = ['stocks-sync', 'stock-digest'];
const JOBS = [
  'stocks-fetch', 'stocks-resolve-names', 'stocks-snapshot', 'stocks-watch', 'stocks-notify',
  'stock-portfolio-fetch', 'stock-portfolio-snapshot', 'stock-sector-lookup', 'stock-digest-build',
];
const SERVICES = ['trading212', 'trading212-instruments', 'finnhub', 'openfigi'];

const apply = process.argv.includes('--apply');

console.log(`── cleanup-stocks (${apply ? 'APPLY' : 'dry run, pass --apply to delete'}) ──\n`);

if (!apply) {
  console.log(`workflows: ${WORKFLOWS.join(', ')}`);
  for (const name of JOBS) {
    const size = ledgerSize(name);
    console.log(`job ${name}: ${size.workItems} ledger row(s), ${size.workItemRuns} per-run record(s), plus its runs and logs`);
  }
  console.log(`services: ${SERVICES.join(', ')} (definition, usage meter, consumers, cached responses)`);
  console.log('\nnothing deleted.');
} else {
  let total = 0;
  const report = (label: string, r: object): void => {
    console.log(`${label}: ${Object.entries(r).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    total += Object.values(r).reduce((a: number, b) => a + Number(b), 0);
  };
  for (const name of WORKFLOWS) report(`workflow ${name}`, deleteWorkflowCompletely(name));
  for (const name of JOBS) report(`job ${name}`, deleteJobCompletely(name));
  for (const name of SERVICES) report(`service ${name}`, deleteServiceCompletely(name));
  console.log(total > 0 ? `\ndone: ${total} row(s) removed.` : '\ndone: nothing to remove (already clean).');
}
