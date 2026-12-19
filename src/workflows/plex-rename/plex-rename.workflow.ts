import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Canonical Plex library renamer. Years of accumulated release-named files
 * ([Erai-raws] ..., Movie.Name.2016.2160p...) were matched in Plex only via
 * manual fix-ups — if the Plex database were ever lost, none of that matching
 * is reproducible from the filenames. This workflow renames files/folders to
 * the canonical Plex conventions (Title (Year) {tmdb-N}/..., Show (Year)
 * {tvdb-N}/Season NN/..., plus a .plexmatch per show) using Plex's OWN current
 * matches as the source of truth, so the whole library becomes
 * deterministically re-discoverable from disk alone. Plex can number a season
 * differently from its files, so plan holds an episode rename unless the file's
 * original name and length agree with the episode Plex shows it as.
 *
 * discover → plan → verify are read-only. apply is the only stage that changes
 * files: a same-share move is one atomic rename, a cross-share or case-only
 * move is copy → checksum-verify → delete-original, both behind a write-ahead
 * journal and a 30/day quota. It runs in REPORT-ONLY rehearsal mode until the
 * owner flips PLEX_RENAME_APPLY_ENABLED=1 after the probation review. confirm
 * then verifies Plex re-associated each moved file (at the same ratingKey, or
 * at the target path under a new one after a consolidation merge) and
 * re-selects the artwork that was showing before the move.
 *
 * Every stage's output is its own work_items ledger (see contracts.ts). verify,
 * apply and confirm also read the discover rows, so each has its own edge from
 * discover. apply is the product stage.
 */
const workflow: WorkflowDefinition = {
  name: 'plex-rename',
  category: 'regular-maintenance',
  description:
    'Plans (and, once the probation gate is enabled, applies) canonical Plex-convention renames for every ' +
    'movie and TV episode file, using Plex\'s own matches as truth: "Title (Year) {tmdb-N}" folders, ' +
    '"Show (Year) {tvdb-N}/Season NN" trees, and a .plexmatch per show — so the library re-matches ' +
    'deterministically if the Plex database is ever lost. An episode is only renamed when its original name and ' +
    'length agree with the episode Plex shows it as; doubtful ones are left alone for plex-episode-check. Daily; report-only until apply is enabled.',
  idempotencyNote:
    'Discover, plan, and verify are snapshots recomputed fresh every run — a file\'s rename DECISION always ' +
    'reflects the current library state, and a renamed file converges to "already canonical" automatically. ' +
    'The mutating apply stage (when enabled) moves each physical file at most once, ever, via its own ' +
    'permanent ledger — re-moving a file requires manually unsticking its apply row from the dashboard.',
  schedule: '0 5 * * *',
  jobs: [
    { job: 'plex-rename-discover' },
    { job: 'plex-rename-plan', dependsOn: ['plex-rename-discover'] },
    // verify, apply and confirm each read the discover rows as well as the stage
    // before them, so each depends on discover directly.
    { job: 'plex-rename-verify', dependsOn: ['plex-rename-discover', 'plex-rename-plan'] },
    { job: 'plex-rename-apply', dependsOn: ['plex-rename-discover', 'plex-rename-verify'] },
    { job: 'plex-rename-confirm', dependsOn: ['plex-rename-discover', 'plex-rename-apply'] },
  ],
};

export default workflow;
