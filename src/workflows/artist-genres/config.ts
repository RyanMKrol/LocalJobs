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

  /** How far back plays count. */
  windowDays: envInt('ARTIST_GENRES_WINDOW_DAYS', 30),
  /** An album counts once its plays add up to this many times through. */
  minListens: envInt('ARTIST_GENRES_MIN_LISTENS', 2),
  /** Drop an album when one track has this share of its plays: a song on repeat, not an album. */
  singleTrackRatio: 0.7,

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
