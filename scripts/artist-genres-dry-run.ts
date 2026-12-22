/**
 * What would artist-genres card right now? Writes nothing: no Anki notes, no ledger, no files.
 * It reads the play log and the Anki deck, and calls MusicBrainz and Claude for real.
 *
 *   npm run artist-genres:dry-run                    # the real threshold, five full listens
 *   npm run artist-genres:dry-run -- --min-listens=1 # a lower one, to try the rest of the chain
 *
 * It starts with the albums closest to the threshold and how far each has got, track by track.
 *
 * Run it from the main checkout: a worktree has its own empty database.
 */
import 'dotenv/config';
import '../src/workflows/registry.js'; // registers the services, so rate limits apply
import { isWorkItemDone } from '../src/db/store.js';
import { ankiClient } from '../src/services/anki-client.js';
import { fetchArtistGenres, normaliseName } from '../src/services/musicbrainz-client.js';
import { artistGenresConfig as cfg } from '../src/workflows/artist-genres/config.js';
import { artistsOf, coverageLine, whyNot } from '../src/workflows/artist-genres/select.js';
import { allAlbums, findAlbums } from '../src/workflows/artist-genres/stages/albums.js';
import { artistsInDeck } from '../src/workflows/artist-genres/stages/artists.js';
import { DELIVER_JOB } from '../src/workflows/artist-genres/stages/deliver.js';
import { askForPicks, checkPick } from '../src/workflows/artist-genres/stages/pick.js';
import type { Candidate } from '../src/workflows/artist-genres/types.js';

const flag = process.argv.find((a) => a.startsWith('--min-listens='))?.split('=')[1];
const minListens = flag === undefined ? cfg.minFullListens : Number(flag);
if (!(minListens > 0)) throw new Error('--min-listens must be a number above 0');

const top = allAlbums().slice(0, 10);
console.log(`The ${top.length} most listened album(s), towards ${minListens} full listens:`);
top.forEach((a, i) => console.log(
  `${String(i + 1).padStart(2)}. ${a.fullListens}/${minListens}  "${a.name}" by ${a.artists.map((x) => x.name).join(', ')}` +
  `${a.editions > 1 ? ` (${a.editions} editions)` : ''}  ${whyNot(a, { minFullListens: minListens, minSingleTracks: cfg.minSingleTracks }) ?? '✓ counts'}\n` +
  `       ${a.plays} plays; ${coverageLine(a, minListens)}`));
console.log('');

const albums = findAlbums(() => {}, minListens);
console.log(`${albums.length} album(s) count`);
let known = new Set<string>();
try { known = await artistsInDeck(ankiClient()); } catch (e) { console.log(`(deck not checked: ${(e as Error).message})`); }
const artists = artistsOf(albums).filter((a) => !isWorkItemDone(DELIVER_JOB, a.id, cfg.maxAttempts) && !known.has(normaliseName(a.name)));
console.log(`\n${artists.length} new artist(s)`);

const candidates: Candidate[] = [];
for (const a of artists) candidates.push({ ...a, ...(await fetchArtistGenres(a)) });
for (let i = 0; i < candidates.length; i += cfg.batchSize) {
  const batch = candidates.slice(i, i + cfg.batchSize);
  const answers = await askForPicks(batch);
  for (const c of batch) {
    try {
      const p = checkPick(c, answers.get(c.id));
      console.log(`  ${p.name}: ${p.picked.join(' · ')}${p.unverified ? '  [not all from MusicBrainz]' : ''}  (${p.album}, ${p.month})`);
    } catch (e) {
      console.log(`  ${c.name}: rejected, ${(e as Error).message}`);
    }
  }
}
console.log('\nDry run: nothing was added to Anki or recorded.');
process.exit(0);
