import { listSpotifyPlaysSince, spotifyPlayLog } from '../../../db/store.js';
import type { JobContext } from '../../../engine/index.js';
import { artistGenresConfig as cfg } from '../config.js';
import { artistsOf, countAlbums, whyNot } from '../select.js';
import type { AlbumListen } from '../types.js';

export function findAlbums(log: JobContext['log'], now = new Date(), minListens = cfg.minListens): AlbumListen[] {
  const since = new Date(now.getTime() - cfg.windowDays * 86_400_000).toISOString();
  const plays = listSpotifyPlaysSince(since);
  const whole = spotifyPlayLog();
  log(`${plays.length} play(s) in the last ${cfg.windowDays} days; the log goes back to ${whole.first ?? 'nothing yet'}`);
  const all = countAlbums(plays);
  const kept = all.filter((a) => {
    const reason = whyNot(a, { minListens, singleTrackRatio: cfg.singleTrackRatio });
    const what = `"${a.name}" by ${a.artists.map((x) => x.name).join(', ')} (${a.plays} plays of ${a.totalTracks} tracks)`;
    log(reason ? `  left out ${what}: ${reason}` : `  counts: ${what}, ${a.listens.toFixed(1)} listens`);
    return !reason;
  });
  log(`${all.length} album(s) considered, ${kept.length} count`);
  return kept;
}

export const albumArtistIds = (): string[] => artistsOf(findAlbums(() => {})).map((a) => a.id);
