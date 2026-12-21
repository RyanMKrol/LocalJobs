import { defineService } from './lib.js';

/** MusicBrainz web service: free, no key. The client is in musicbrainz-client.ts. */
const service = defineService({
  name: 'musicbrainz',
  category: 'api',
  description: 'MusicBrainz web service: finds an artist and the genres its editors have given them.',
  envPrefix: 'MUSICBRAINZ',
  minIntervalMs: { fallback: 1100 },
  paid: false,
  rateLimitSource:
    'MusicBrainz\'s rate limiting docs (https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting) allow one request ' +
    'a second on average per client. 1100 ms keeps just under that.',
});

export default service;
