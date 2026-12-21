import { dirname } from 'node:path';
import { eachItem, ensureDirs, readJsonFile, writeJsonFile, type ItemTally, type JobContext } from '../../../engine/index.js';
import { fetchArtistGenres } from '../../../services/musicbrainz-client.js';
import { artistGenresConfig as cfg } from '../config.js';
import type { Store } from '../contracts.js';
import type { Candidate, NewArtist } from '../types.js';

export const CANDIDATES_JOB = 'artist-genres-candidates';

export async function runCandidates(ctx: JobContext, artists: NewArtist[], lookup: typeof fetchArtistGenres = fetchArtistGenres): Promise<ItemTally> {
  const file = cfg.candidatesFile;
  ensureDirs(dirname(file));
  const store = readJsonFile<Store<Candidate>>(file, {});
  writeJsonFile(file, store); // an empty store is a valid output
  return eachItem(ctx, CANDIDATES_JOB, artists.filter((a) => !a.inDeck),
    { key: (a) => a.id, title: (a) => a.name, maxAttempts: cfg.maxAttempts },
    async ({ inDeck: _, ...artist }) => {
      const found = await lookup(artist);
      const genres = found.genres.map((g) => g.name).join(', ');
      ctx.log(`  ${found.mbid ? `found by ${found.matchedBy}: ${genres || 'no genres listed'}` : 'not found on MusicBrainz, or several artists share the name'}`);
      store[artist.id] = { ...artist, ...found };
      writeJsonFile(file, store);
      return { mbid: found.mbid, matchedBy: found.matchedBy, genres };
    });
}
