import { defineStage } from '../../../engine/index.js';
import { discoveredFiles, renamePlan } from '../contracts.js';
import { runPlan } from './plan.js';

export default defineStage({
  name: 'plex-rename-plan',
  description:
    'Computes each discovered file\'s canonical Plex-convention rename decision using the pure naming engine ' +
    '(naming.ts): movies become "Title (Year) {tmdb-N}/Title (Year) {tmdb-N}.ext" and episodes become ' +
    '"Show (Year) {tvdb-N}/Season NN/Show (Year) - sNNeNN - Title.ext", with full sanitization for the real ' +
    'Plex scanner hazards (semicolon truncation, bracket-ignore, special folder names). Every decision — ' +
    'rename (with exact from → to and the planned operations), already-canonical, or a typed skip reason ' +
    '(missing ids, multi-version, disc images, collisions, doubtful episodes, and more) — is recorded on the ledger and ' +
    'RECOMPUTED on every run, since plans are derived state that improves as metadata and the engine do. ' +
    'A cross-item pass downgrades any two files computing the same target to collision skips. For shows with an ' +
    'episode rename waiting, it then checks that each file really is the episode Plex shows it as, comparing the ' +
    'file\'s original name and running time with TMDB\'s current episode list (identity.ts). Renames that fail the ' +
    'check are held, with the reason. plex-episode-check reports them, and corrects the certain ones. No media file is touched ' +
    'and nothing in Plex is changed. The from → to for every planned ' +
    'rename is visible per item in the run\'s Inputs & Outputs panel — this is the report the owner reviews ' +
    'during the probation period before enabling the mutating apply stage.',
  timeoutMs: 900_000,
  maxRetries: 3,
  inputs: { files: { artifact: discoveredFiles } },
  outputs: { plan: { artifact: renamePlan } },
  // A file that is already canonical, or that the plan skips, is finished: no later stage
  // records it. Without this, a limited run kept picking such a file and doing nothing.
  settles: (d) => d.decision === 'already-canonical' || d.decision === 'skip',
  async run(ctx) {
    await runPlan(ctx);
  },
});
