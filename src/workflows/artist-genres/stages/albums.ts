import { listSpotifyAlbums, listSpotifyPlaysSince, spotifyPlayLog } from '../../../db/store.js';
import type { JobContext } from '../../../engine/index.js';
import { artistGenresConfig as cfg, listenRules } from '../config.js';
import { artistsOf, countAlbums, progressLine, whyNot } from '../select.js';
import type { AlbumListen } from '../types.js';

/** Every album in the whole play log, with its full listens, most listened first. */
export function allAlbums(): AlbumListen[] {
  return countAlbums(listSpotifyPlaysSince(''), listenRules(), listSpotifyAlbums());
}

/** How many near misses to log each run, so progress can be followed without a long list. */
const SHOW = 10;

export function findAlbums(log: JobContext['log'], minFullListens = cfg.minFullListens): AlbumListen[] {
  const whole = spotifyPlayLog();
  const all = allAlbums();
  log(`${whole.plays} play(s) in the log since ${whole.first ?? 'nothing yet'}; an album counts at ${minFullListens} full listens, ` +
    `each one run through it in order covering ${Math.round(cfg.minCoverage * 100)}% of its tracks, with no pause over ` +
    `${cfg.maxGapHours} hours and no more than ${cfg.maxInterruptingPlays} other track(s) in a row`);
  const kept: AlbumListen[] = [];
  let shown = 0;
  for (const a of all) {
    const reason = whyNot(a, { minFullListens, minSingleTracks: cfg.minSingleTracks });
    const what = `"${a.name}" by ${a.artists.map((x) => x.name).join(', ')}` +
      `${a.editions > 1 ? ` (${a.editions} editions)` : ''}: ${progressLine(a)}`;
    if (!reason) { kept.push(a); log(`  counts: ${what}`); }
    else if (shown++ < SHOW) log(`  not yet: ${what}; ${reason}`);
  }
  log(`${all.length} album(s) considered, ${kept.length} count`);
  return kept;
}

export const albumArtistIds = (): string[] => artistsOf(findAlbums(() => {})).map((a) => a.id);
