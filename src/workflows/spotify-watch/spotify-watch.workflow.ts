import type { WorkflowDefinition } from '../../core/types.js';

const workflow: WorkflowDefinition = {
  name: 'spotify-watch',
  category: 'second-brain',
  description:
    'Checks every hour that the Spotify play log is still being updated, and sends a push when the poll has failed or ' +
    'has not run for about three hours.',
  idempotencyNote:
    'It only reads the time of the last good poll and remembers whether it has told you, so extra runs change nothing.',
  // Half an hour after the poll at :20. Its own workflow because a poll that is not running cannot say so.
  schedule: '50 * * * *',
  jobs: [{ job: 'spotify-watch-check' }],
};

export default workflow;
