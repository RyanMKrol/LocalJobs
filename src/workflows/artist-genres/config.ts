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
  /** A full listen is one run through the album in order (select.ts) that covers this share of its tracks. */
  minCoverage: 0.6,
  /** A pause longer than this ends a run. */
  maxGapHours: 4,
  /** One track from elsewhere between two of the album's (a song queued mid-album) is allowed, as often as it
   *  happens. This many in a row are allowed; one more ends the run. */
  maxInterruptingPlays: 1,
  /** Playing the same track again straight away does not end a run; it counts once. Going back further does. */
  allowImmediateRepeat: true,
  /** A track played for less than half its length was skipped: it does not count towards a run, and does not end it. */
  minPlayedFraction: 0.5,
  /** Spotify files EPs as singles: one with this many tracks counts as an album. Compilations never do. */
  minSingleTracks: 4,

  /** What marks a live rendition in a track name (Spotify has no flag for it): "Live" straight after " - " or an
   *  opening bracket, and then nothing more, punctuation, a year, or one of these words. "Live Forever", "Alive"
   *  and "Rise (Live Your Life)" are songs, not renditions. */
  liveTrack: new RegExp(
    '(?:\\s[-\u2013\u2014]\\s+|[(\\[]\\s*)live!?(?=\\s*(?:$|[)\\]/,;:|&]|[-\u2013\u2014]\\s)|\\s+(?:[\'\u2019]?\\d|(?:' +
    'at|from|in|on|and|version|edit|mix|take|session|sessions|recording|performance|acoustic|bonus|remaster|remastered|lounge|aid' +
    ')\\b))', 'i'),
  /** Live tracks are left out of an album, unless at least this share of it is live: then it is a live album and all count. */
  liveAlbumShare: 0.5,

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

/** The listening rules in the shape `countAlbums` takes. */
export const listenRules = () => ({
  minCoverage: artistGenresConfig.minCoverage,
  maxGapMs: artistGenresConfig.maxGapHours * 3_600_000,
  maxInterruptingPlays: artistGenresConfig.maxInterruptingPlays,
  allowImmediateRepeat: artistGenresConfig.allowImmediateRepeat,
  minPlayedFraction: artistGenresConfig.minPlayedFraction,
  liveTrack: artistGenresConfig.liveTrack,
  liveAlbumShare: artistGenresConfig.liveAlbumShare,
});
