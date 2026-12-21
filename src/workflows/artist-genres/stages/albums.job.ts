import { defineStage } from '../../../engine/index.js';
import { artistGenresConfig as cfg } from '../config.js';
import { listenedAlbums } from '../contracts.js';
import { albumArtistIds, findAlbums } from './albums.js';

export default defineStage({
  name: 'artist-genres-albums',
  description:
    'Reads the last 30 days of the Spotify play log, which the spotify-plays workflow fills, and works out how many ' +
    'times each album was played through: its plays divided by its number of tracks. Keeps the albums at two or more ' +
    '(ARTIST_GENRES_MIN_LISTENS), and drops any where a single track has 70% or more of the plays, since that is a song ' +
    'on repeat. Makes no outside calls. A manual run can be limited to the first few artists.',
  timeoutMs: 60_000,
  maxRetries: 1,
  // The inputs are artists seen on Spotify. They are read from the play log, which is a local
  // copy of what that service returned, never from this workflow's own ledger.
  inputKeysService: 'spotify',
  inputKeys: albumArtistIds,
  outputs: { albums: { artifact: listenedAlbums, location: () => cfg.albumsFile } },
  async run(ctx) {
    ctx.output('albums').write(findAlbums(ctx.log));
  },
});
