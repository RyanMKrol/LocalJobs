import { defineService } from './lib.js';

/** The Anki desktop app on this machine, through the AnkiConnect add-on. The client is in
 *  anki-client.ts. No limits: it is a local app. */
const service = defineService({
  name: 'anki',
  category: 'local',
  description: 'The Anki desktop app, through the AnkiConnect add-on on port 8765. Anki must be open.',
  paid: false,
  rateLimitSource: 'A local app the owner controls: no external rate limit or quota applies.',
});

export default service;
