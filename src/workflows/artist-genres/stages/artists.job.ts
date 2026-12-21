import { defineStage } from '../../../engine/index.js';
import { ankiClient } from '../../../services/anki-client.js';
import { artistGenresConfig as cfg } from '../config.js';
import { listenedAlbums, newArtists } from '../contracts.js';
import { findNewArtists } from './artists.js';

export default defineStage({
  name: 'artist-genres-artists',
  description:
    'Lists the artists of the albums it is handed, each once, with the album that was listened to most. Leaves out ' +
    'artists whose card is already recorded in the ledger, and the "Various Artists" of compilations. If anyone is left ' +
    'it reads the artists already in the Music::Genres deck and marks those, so a card is never made twice even after ' +
    'the ledger has been reset. That read needs Anki to be open. It changes nothing in Anki.',
  timeoutMs: 120_000,
  maxRetries: 1,
  inputs: { albums: { artifact: listenedAlbums } },
  outputs: { artists: { artifact: newArtists, location: () => cfg.artistsFile } },
  async run(ctx) {
    ctx.output('artists').write(await findNewArtists(ctx, ctx.input('albums').read(), ankiClient()));
  },
});
