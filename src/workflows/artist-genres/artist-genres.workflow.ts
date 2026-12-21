import type { WorkflowDefinition } from '../../core/types.js';

const workflow: WorkflowDefinition = {
  name: 'artist-genres',
  category: 'second-brain',
  description:
    'Once a week, finds the albums you have played through at least twice in the last 30 days and adds an Anki card for ' +
    'each new artist: the artist on the front, three genres on the back.',
  idempotencyNote:
    'Each artist gets one card, ever. An artist already recorded, or already in the Anki deck, is not added again.',
  // Sunday morning, after the night's long jobs. Anki has to be open.
  schedule: '0 8 * * 0',
  after: ['spotify-plays'],
  maxConcurrency: 1,
  jobs: [
    { job: 'artist-genres-albums' },
    { job: 'artist-genres-artists', dependsOn: ['artist-genres-albums'] },
    { job: 'artist-genres-candidates', dependsOn: ['artist-genres-artists'] },
    { job: 'artist-genres-pick', dependsOn: ['artist-genres-candidates'] },
    { job: 'artist-genres-deliver', dependsOn: ['artist-genres-artists', 'artist-genres-pick'] },
  ],
};

export default workflow;
