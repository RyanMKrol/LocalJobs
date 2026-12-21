import type { WorkflowDefinition } from '../../core/types.js';

const workflow: WorkflowDefinition = {
  name: 'spotify-plays',
  category: 'second-brain',
  description:
    'Reads the last 50 tracks played on Spotify every hour and adds the new ones to a play log in the database. ' +
    'Spotify only keeps those 50, so this log is the only full history.',
  idempotencyNote:
    'A play is identified by its time and its track, so reading the same 50 again adds nothing twice.',
  // Clear of the stages that start on the hour and of mount-keeper at :45.
  schedule: '20 * * * *',
  // A push per run would be 24 a day. poll.ts and spotify-watch send the ones that matter.
  notifyEnabled: false,
  jobs: [{ job: 'spotify-plays-poll' }],
};

export default workflow;
