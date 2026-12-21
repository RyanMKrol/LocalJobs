import type { WorkflowDefinition } from '../../core/types.js';

/**
 * vault-sync — a mirror that copies the markdown output of six
 * source workflows (places, perfumes, plex-profiles, listening-digest,
 * workouts-sync, media-reviews) into the owner's second-brain vault folder
 * (~/SecondBrain by default, SECOND_BRAIN_VAULT_DIR to override), organized
 * one folder per source with prettified filenames. The vault is a READ-ONLY
 * mirror: the sync always overwrites a vault copy when its source changes,
 * and never deletes anything. Three stages: the export reads the source jobs'
 * ledgers and copies what changed, the index stage writes an _index.tsv into
 * each data folder so the vault can be searched without reading every file, and
 * the last one fails (making the run partial) if a source's own latest run did.
 *
 * Daily at 07:30, after the nightly perfumes (02:00), places (03:00), and
 * media-reviews (04:00) runs, so new profiles and reviews reach the vault the
 * same morning they're built. The clock is only the usual case: `after` names
 * the six sources, so if one of them is still running at 07:30 (a long places
 * night, the Saturday plex-profiles rebuild) this run waits for it to finish
 * instead of copying a folder that is half-way through being rewritten.
 */
const workflow: WorkflowDefinition = {
  name: 'vault-sync',
  category: 'second-brain',
  description: 'Mirrors the markdown output of the places, perfumes, plex-profiles, listening-digest, workouts-sync, and media-reviews workflows into a second-brain vault folder on disk (~/SecondBrain by default), one folder per source with human-friendly filenames. Copy-only: source files stay in each workflow\'s data/out, and nothing is ever deleted from the vault. Then writes a searchable _index.tsv table into each data folder, and ends partial if one of those workflows did not finish cleanly since the last sync. Daily.',
  idempotencyNote: 'Each source item is tracked by its source ledger row\'s last-updated marker: a vault copy is only (re)written when the source item has been re-recorded since the last sync, or when the vault copy has been deleted by hand. Re-running when nothing changed writes nothing, so the sync is safe to trigger any time.',
  schedule: '30 7 * * *',
  after: ['places', 'perfumes', 'plex-profiles', 'listening-digest', 'workouts-sync', 'media-reviews'],
  jobs: [
    { job: 'vault-sync-export' },
    { job: 'vault-sync-index', dependsOn: ['vault-sync-export'] },
    { job: 'vault-sync-check-sources', dependsOn: ['vault-sync-index'] },
  ],
};

export default workflow;
