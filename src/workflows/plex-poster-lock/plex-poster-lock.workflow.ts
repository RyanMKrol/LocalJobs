import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Lock the poster of every film, show and season that is not locked yet, once a
 * week, half an hour after plex-poster-backup.
 *
 * A separate workflow rather than a fifth stage of the backup, so that the backup
 * stays read-only towards Plex: nothing that runs there can change a poster.
 * `after` makes it wait for a backup still running, so a new title's poster is in
 * the archive before it is locked.
 */
const workflow: WorkflowDefinition = {
  name: 'plex-poster-lock',
  category: 'regular-maintenance',
  description:
    'Locks the poster of every film, show and season in Plex that is not locked yet, once a week. A ' +
    'locked poster is left alone by Plex\'s metadata refresh; an unlocked one can be replaced by it, ' +
    'which is how posters used to change on their own. It only sets the lock: the picture stays the ' +
    'same, and the owner can still choose or upload another one. Newly added titles are the ones it ' +
    'normally finds. If far more posters than usual are unlocked, it locks nothing and fails, because ' +
    'that points to a Plex problem to look at first.',
  idempotencyNote:
    'Plex itself is the record: each run reads which posters are locked and only touches the ones that ' +
    'are not. Running it twice in a row locks nothing the second time.',
  schedule: '30 4 * * 0',
  after: ['plex-poster-backup'],
  jobs: [{ job: 'plex-poster-lock-run' }],
};

export default workflow;
