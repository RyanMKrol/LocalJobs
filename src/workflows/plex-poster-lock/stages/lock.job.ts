import { defineStage } from '../../../engine/index.js';
import { plexPosterLockConfig } from '../config.js';
import { lockResult } from '../contracts.js';
import { runLock } from './lock.js';

export default defineStage({
  name: 'plex-poster-lock-run',
  description:
    'Lists every film, show and season in every film and TV library, reads live from Plex which of ' +
    'their posters are locked, and locks the ones that are not. Libraries named in ' +
    'PLEX_POSTER_IGNORE_LIBRARIES are left out, and so is a title with no poster. Locking changes ' +
    'nothing but the lock. It refuses to start, changing nothing, when Plex did not say whether some ' +
    'posters are locked or when more than PLEX_POSTER_LOCK_MAX (default 200) are unlocked at once. ' +
    'Afterwards it reads the locks back, because Plex can answer a write with success and not do it, ' +
    'and it fails naming any title whose lock did not take. It keeps no ledger: Plex holds the locks, ' +
    'so a retry only picks up what is still unlocked.',
  timeoutMs: 1_200_000,
  maxRetries: 2,
  outputs: { result: { artifact: lockResult } },
  async run(ctx) {
    const result = await runLock(ctx, { maxPerRun: plexPosterLockConfig.maxPerRun() });
    ctx.output('result').write(result);
    if (result.failed.length > 0) {
      throw new Error(`${result.failed.length} poster(s) could not be locked: ${result.failed.slice(0, 10).map((f) => f.label).join(', ')}${result.failed.length > 10 ? ', ...' : ''}`);
    }
  },
});
