import type { WorkflowDefinition } from '../../core/types.js';

/**
 * Weekly check for films that belong in one of the owner's Plex collections and are not in it.
 *
 * It runs just after `missing-movies` because that audit asks TMDB for the same films: its
 * answers are still in the response cache, so this one makes almost no calls of its own.
 */
const workflow: WorkflowDefinition = {
  name: 'plex-collection-check',
  category: 'regular-maintenance',
  description:
    'Once a week, looks for films in your Plex library that belong in one of your collections but ' +
    'are not in it, and tells you about each one once. Your collections are hand-made lists, so Plex ' +
    'never adds a new film to them by itself. This only tells you: it never changes a collection.',
  idempotencyNote:
    'Every run compares the whole library again. It remembers which film and collection pairs it has ' +
    'told you about, so each one is announced once.',
  schedule: '30 9 * * 1',
  after: ['missing-movies'],
  jobs: [
    { job: 'plex-collections-list' },
    { job: 'plex-collections-match', dependsOn: ['plex-collections-list'] },
    { job: 'plex-collections-notify', dependsOn: ['plex-collections-match'] },
  ],
};

export default workflow;
