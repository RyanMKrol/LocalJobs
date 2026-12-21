import { defineService } from './lib.js';

/** Spotify Web API, read-only: the owner's recently played tracks. The client is in
 *  spotify-client.ts. Free, and Spotify does not publish the quota numbers. */
const service = defineService({
  name: 'spotify',
  category: 'api',
  description: 'Spotify Web API (read-only): the recently played tracks the play log is built from.',
  envPrefix: 'SPOTIFY',
  ratePerMinute: { fallback: 20 },
  paid: false,
  rateLimitSource:
    'Spotify\'s rate limit docs give no numbers, only that a 429 carries Retry-After. ratePerMinute=20 is our own ' +
    'courtesy pacing: the hourly poll makes one call an hour.',
});

export default service;
