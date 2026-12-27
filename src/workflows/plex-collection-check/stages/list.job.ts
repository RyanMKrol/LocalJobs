import { defineStage } from '../../../engine/index.js';
import { collectionCheckConfig } from '../config.js';
import { collectionLibrary } from '../contracts.js';
import { runList } from './list.js';

export default defineStage({
  name: 'plex-collections-list',
  description:
    'Reads the Plex film library (PLEX_MOVIE_SECTION): every film with its TMDB id and directors, and ' +
    'every collection with the films in it. It only reads. Nothing is cached, so a collection fixed a ' +
    'moment ago reads as fixed. It fails, writing nothing, when Plex returns no films, no collections, ' +
    'or fewer films for a collection than Plex says it holds, because each of those would make films ' +
    'look as if they were missing from a collection.',
  timeoutMs: 600_000,
  maxRetries: 3,
  outputs: { library: { artifact: collectionLibrary, location: () => collectionCheckConfig.libraryOut } },
  async run(ctx) {
    ctx.output('library').write(await runList(ctx));
  },
});
