import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';
import type { AnkiModel } from '../../services/anki-client.js';
import { envInt } from '../../services/lib.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

export const artistGenresConfig = {
  albumsFile: resolve(dataDir, 'out', 'albums.json'),
  artistsFile: resolve(dataDir, 'out', 'new-artists.json'),
  candidatesFile: resolve(dataDir, 'out', 'candidates.json'),
  picksFile: resolve(dataDir, 'out', 'picks.json'),

  /** An artist gets a card once one of their albums has been played start to finish this many times, ever. */
  minFullListens: envInt('ARTIST_GENRES_MIN_FULL_LISTENS', 5),
  /** A full listen: this share of the album's tracks played. Allows a skipped track or two, and no song on repeat. */
  trackCoverage: 0.8,
  /** Spotify files EPs as singles: one with this many tracks counts as an album. Compilations never do. */
  minSingleTracks: 4,

  model: process.env.ARTIST_GENRES_MODEL ?? 'claude-sonnet-5',
  /** Artists per Claude call. */
  batchSize: 20,
  maxAttempts: 4,

  deck: 'Music::Genres',
  /** Put on a card when Claude had to supply a genre that MusicBrainz does not list. */
  unverifiedTag: 'genres-unverified',
};

/** One template on purpose: artist to genres is the only direction that makes sense. */
export const noteType: AnkiModel = {
  name: 'Artist Genres',
  fields: ['Artist', 'Genres', 'Source'],
  front: '<div class="artist">{{Artist}}</div>',
  back: '{{FrontSide}}\n<hr id="answer">\n<div class="genres">{{Genres}}</div>\n<div class="source">{{Source}}</div>',
  css: '.card { font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; text-align: center; font-size: 24px; }\n' +
    '.artist { font-size: 32px; font-weight: 600; }\n' +
    '.source { margin-top: 16px; font-size: 14px; opacity: 0.6; }',
};
