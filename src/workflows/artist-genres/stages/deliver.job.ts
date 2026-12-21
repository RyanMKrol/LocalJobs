import { defineStage } from '../../../engine/index.js';
import { ankiClient } from '../../../services/anki-client.js';
import { delivery, genrePicks, newArtists } from '../contracts.js';
import { DELIVER_JOB, runDeliver } from './deliver.js';

export default defineStage({
  name: DELIVER_JOB,
  description:
    'Adds one Anki card per artist to the Music::Genres deck: the artist on the front, and the three genres with the ' +
    'album and month on the back. Makes the deck and the Artist Genres note type if they are missing, and touches no ' +
    'other deck or note type. It looks for the artist in the deck first, so nothing is added twice. Each artist is ' +
    'recorded once its card is in, and then Anki syncs to AnkiWeb. Anki must be open: if it is not, the stage fails and ' +
    'the next run delivers the same artists.',
  timeoutMs: 600_000,
  maxRetries: 2,
  inputs: { artists: { artifact: newArtists }, picks: { artifact: genrePicks } },
  outputs: { cards: { artifact: delivery } },
  describeItem: (d) => ({ title: String(d.name ?? ''), fields: [{ label: 'Genres', value: String(d.genres ?? 'already in the deck') }] }),
  async run(ctx) {
    ctx.output('cards').write(await runDeliver(ctx, ctx.input('artists').read(), ctx.input('picks').read(), ankiClient()));
  },
});
