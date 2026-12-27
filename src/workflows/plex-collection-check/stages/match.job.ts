import { defineStage } from '../../../engine/index.js';
import { collectionCheckConfig } from '../config.js';
import { collectionLibrary, collectionSuggestions } from '../contracts.js';
import { runMatch } from './match.js';

export default defineStage({
  name: 'plex-collections-match',
  description:
    'Looks every film up on TMDB (free, paced, and mostly answered from the cache missing-movies filled ' +
    'half an hour earlier) and works out which films belong in a collection they are not in. A film ' +
    'belongs when at least two others of its TMDB series are in the collection, when its title starts ' +
    'with the collection\'s name, or when a rule in rules.ts says so: a studio, a director, or a title. ' +
    'Collections chosen by taste are left out. It writes each film, its collection and the reason. If ' +
    'any lookup fails it writes nothing and fails, so that no film is quietly left out.',
  timeoutMs: 1_200_000,
  maxRetries: 3,
  inputs: { library: { artifact: collectionLibrary } },
  outputs: { suggestions: { artifact: collectionSuggestions, location: () => collectionCheckConfig.suggestionsOut } },
  async run(ctx) {
    ctx.output('suggestions').write(await runMatch(ctx, ctx.input('library').read()));
  },
});
