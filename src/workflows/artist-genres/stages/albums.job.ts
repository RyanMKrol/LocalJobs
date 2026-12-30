import { defineStage } from '../../../engine/index.js';
import { artistGenresConfig as cfg } from '../config.js';
import { listenedAlbums } from '../contracts.js';
import { albumArtistIds, findAlbums } from './albums.js';

export default defineStage({
  name: 'artist-genres-albums',
  description:
    'Reads the whole Spotify play log, which the spotify-plays workflow fills, and works out how many times each album ' +
    'was played start to finish: runs through it in order (skipping is fine, and so is one queued song from elsewhere; ' +
    'going back, two other tracks in a row or a pause of over four hours ends a run) that cover 60% of its tracks, against the real track list the poll fetches. ' +
    'A track played for under half its length does not count. Live renditions, told by their names, are left out of an album unless at least half of it is live. Compilations are left out, and so is any release under four tracks. Playlist ' +
    'plays count like any other. Editions of one record (deluxe, remastered) count as one album, ' +
    'measured against the smallest. Keeps the albums at five full listens or more (ARTIST_GENRES_MIN_FULL_LISTENS) and ' +
    'logs the ten closest of the rest. Makes no outside calls. A manual run can be limited to the first few artists.',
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
