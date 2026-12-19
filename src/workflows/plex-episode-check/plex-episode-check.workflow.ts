import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Is every TV file the episode Plex says it is? Once a week, for the whole library.
 *
 * plex-rename asks the same question every night, but only about shows with a file
 * waiting to be renamed, and its answer to "no" is to leave the file alone. This
 * workflow looks at everything, works out the right numbers where the evidence is
 * complete, and (once PLEX_EPISODE_CORRECT_ENABLED=1) corrects them. What it can't be
 * sure of it reports, once.
 *
 * Separate from plex-rename on purpose: that workflow never guesses at a number, and
 * that rule stays whole. Runs after it, so a season it has just held is looked at, and
 * after the weekly poster backup, so there is a fresh copy of every poster first.
 */
const workflow: WorkflowDefinition = {
  name: 'plex-episode-check',
  category: 'regular-maintenance',
  description:
    'Checks once a week that every TV file is the episode Plex says it is, by comparing the name the file ' +
    "arrived with and its running time with TMDB's episode list. Seasons whose numbers are certainly wrong, and " +
    'whose right numbers are certain, are corrected by renaming the files inside their folder (report-only until ' +
    'PLEX_EPISODE_CORRECT_ENABLED=1). The rest are listed for the owner, each announced once.',
  idempotencyNote:
    'The check is recomputed from the live library every run. A file is never corrected twice: if its season ' +
    'looks wrong again afterwards, it is reported instead. Each finding is announced once.',
  schedule: '45 5 * * 0',
  // The check takes minutes. A run that corrects something also waits for Plex, up to 20 minutes.
  expectedMinutes: 40,
  after: ['plex-rename', 'plex-poster-backup', 'plex-poster-lock'],
  jobs: [{ job: 'plex-episode-check-survey' }, { job: 'plex-episode-check-correct', dependsOn: ['plex-episode-check-survey'] }],
};

export default workflow;
