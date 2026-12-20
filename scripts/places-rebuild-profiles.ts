// Manual repair: give every place with a Gemini result a profile file of its own.
//
// WHY: until December 2026 a profile's file name was the place's name alone, so of
// two places with the same name the second overwrote the first one's file. 13
// places had a saved result and no profile. This writes the missing files from the
// saved results. It makes NO Gemini call and NO Places API call.
//
// It never overwrites or renames an existing profile: a place that already has a
// file keeps it, and a rebuilt one gets a name of its own (the name with its
// city, see `profilePath`). The rebuilt place's ledger row is pointed at its new
// file, so the dashboard and vault-sync pick it up.
//
// IDEMPOTENT: a second run finds nothing missing.
//
// Dry run by default. Run from the main checkout (a worktree has its own, empty database):
//   npx tsx scripts/places-rebuild-profiles.ts            # list the places with no file
//   npx tsx scripts/places-rebuild-profiles.ts --apply    # write their files
import { rebuildProfiles } from '../src/workflows/places/rebuild-profiles.js';

const apply = process.argv.includes('--apply');
console.log(`── places-rebuild-profiles (${apply ? 'APPLY' : 'dry run, pass --apply to write'}) ──\n`);
const r = rebuildProfiles({ apply, log: (m) => console.log(m) });
console.log(`\n${r.checked} place(s) have a saved Gemini result; ${r.missing.length} had no profile file of their own.`);
if (apply) console.log(`${r.rebuilt} file(s) written${r.skipped.length ? `, ${r.skipped.length} could not be rebuilt` : ''}.`);
else console.log('nothing written.');
