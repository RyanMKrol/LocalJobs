// TV-domain thin wrapper over the shared recommender notify
// (src/core/recommender/notify.ts). The stage itself (`tv-recs-notify.job.ts`)
// is built by `makeNotifyStage` and does not go through this file. This wrapper
// (`runTvRecsNotify`, `buildDigest`, `NotifyOpts`) is what the notify tests call.
import type { AnnouncingContext } from '../../../engine/index.js';
import { runRecsNotify } from '../../../core/recommender/notify.js';
import type { NotifyRunOpts } from '../../../core/recommender/notify.js';
import { ensureDirs } from '../lib.js';
import { buildDigest, tvDomain } from './branches.js';

export { buildDigest };

export interface NotifyOpts {
  now?: Date;
  recsFile?: string;
  historyFile?: string;
  reportDir?: string;
}

/**
 * Stage: monthly TV recommendations digest. Reads the verified recommendations.json
 * from tv-rec-merge, drops owner-ignored and already-notified shows, announces
 * just the new picks, marks each notified show success in the tv-recs ledger (so
 * it's never re-notified), and writes a markdown report under data/out/reports/. See
 * src/core/recommender/notify.ts for the full behaviour.
 */
export async function runTvRecsNotify(ctx: AnnouncingContext, opts: NotifyOpts = {}): Promise<void> {
  ensureDirs();
  await runRecsNotify(ctx, tvDomain, opts as NotifyRunOpts);
}
