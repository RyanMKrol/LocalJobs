// Which albums were really listened to, and which artists that brings in. Pure functions.
import type { SpotifyAlbum, SpotifyPlay } from '../../db/store.js';
import { normaliseName } from '../../services/musicbrainz-client.js';
import type { AlbumListen, NewArtist } from './types.js';

export interface AlbumRules { minFullListens: number; minSingleTracks: number }

// A suffix that marks another edition of the same record, not a different record.
const EDITION = 'deluxe|expanded|remaster(?:ed)?|anniversary|edition|version|bonus|reissue|mono|stereo';
const BRACKETED = new RegExp(`\\s*[([][^)\\]]*\\b(?:${EDITION})\\b[^)\\]]*[)\\]]`, 'gi');
const DASHED = new RegExp(`\\s+[-\u2013\u2014]\\s+[^-\u2013\u2014]*\\b(?:${EDITION})\\b.*$`, 'i');

/** An album or track title without its edition markings: "OK Computer (Collector's Edition)" is "ok computer". */
export const baseTitle = (s: string): string => normaliseName(s.replace(BRACKETED, '').replace(DASHED, '')) || normaliseName(s);

/** Whether a track name marks a live rendition ("Song - Live at Wembley"), going by `liveTrack` in config.ts. */
export const isLiveTrack = (name: string, liveTrack: RegExp): boolean => liveTrack.test(name);

/** How a run through an album is judged. All of it is in config.ts. */
export interface ListenRules {
  /** A run is a full listen when it covers this share of the album's tracks. */
  minCoverage: number;
  /** A pause longer than this ends a run. */
  maxGapMs: number;
  /** How many plays from outside the album in a row a run survives (a song queued mid-album). One more ends it. */
  maxInterruptingPlays: number;
  /** Whether playing the same track again straight away leaves the run going (it counts once). */
  allowImmediateRepeat: boolean;
  /** A track played for less than this share of its length was skipped: it does not count, and does not end the run. */
  minPlayedFraction: number;
  /** Matches the name of a live rendition, which is left out of its album. */
  liveTrack: RegExp;
  /** An album with at least this share of live tracks is a live album: all its tracks count. */
  liveAlbumShare: number;
}

interface Run { key: string; lastPos: number; lastAt: number; covered: Set<number>; outside: number }

/**
 * Every album in the plays, most listened first. A full listen is one run through the album in
 * order: consecutive plays of its tracks whose positions only go forward. Skipping tracks is fine.
 * Going back to an earlier track, more than `maxInterruptingPlays` other tracks in a row, or a long
 * pause ends the run, and the run counts when it covered enough of the album. An outside track that
 * is tolerated does not count towards it. `plays` must be oldest first.
 *
 * Editions of one record by the same artist (a deluxe, a remaster) are one album, measured against
 * the smallest edition's real track list (`details`, which the poll fetches once per album). A
 * track is matched by its id within its edition and by its name across editions. A bonus track
 * neither ends a run nor counts towards it, and nor does a live rendition, which is not part of the
 * album's size either, unless the album is a live one. An album whose track list is not known yet gets no
 * full listens.
 */
export function countAlbums(plays: SpotifyPlay[], rules: ListenRules, details: Map<string, SpotifyAlbum> = new Map()): AlbumListen[] {
  const keyOf = (p: SpotifyPlay) => `${p.albumArtists[0]?.id ?? ''}|${baseTitle(p.albumName)}`;
  const groups = new Map<string, SpotifyPlay[]>();
  for (const p of plays) groups.set(keyOf(p), [...(groups.get(keyOf(p)) ?? []), p]);

  // Each album's positions: track name (without edition markings) to its place on the smallest edition.
  const positions = new Map<string, Map<string, number> | null>();
  // How many live tracks were left out of each album, and the live albums, which have none left out.
  const leftOut = new Map<string, number>();
  const liveAlbums = new Set<string>();
  for (const [key, group] of groups) {
    const known = [...new Set(group.map((p) => p.albumId))].map((id) => details.get(id))
      .filter((d): d is SpotifyAlbum => !!d && d.tracks.length > 0);
    if (known.length === 0) { positions.set(key, null); continue; }
    const smallest = known.reduce((a, b) => (b.tracks.length < a.tracks.length ? b : a));
    // The list is in album order already; disc and number, when known, settle it for certain.
    const ordered = smallest.tracks.map((t, i) => ({ t, i }))
      .sort((a, b) => (a.t.disc ?? 0) - (b.t.disc ?? 0) || (a.t.number ?? a.i) - (b.t.number ?? b.i) || a.i - b.i);
    const studio = ordered.filter(({ t }) => !isLiveTrack(t.name, rules.liveTrack));
    const live = ordered.length - studio.length;
    if (live >= rules.liveAlbumShare * ordered.length) liveAlbums.add(key);
    else leftOut.set(key, live);
    const map = new Map<string, number>();
    (liveAlbums.has(key) ? ordered : studio).forEach(({ t }, pos) => { const name = baseTitle(t.name) || t.id; if (!map.has(name)) map.set(name, pos); });
    positions.set(key, map);
  }
  const titleOf = (p: SpotifyPlay) => details.get(p.albumId)?.tracks.find((t) => t.id === p.trackId)?.name ?? p.trackName;
  const nameOf = (p: SpotifyPlay) => baseTitle(titleOf(p)) || p.trackId;

  const full = new Map<string, number>();
  const best = new Map<string, number>();
  const open = new Map<string, Run>();
  const close = (run: Run) => {
    open.delete(run.key);
    const size = positions.get(run.key)?.size ?? 0;
    best.set(run.key, Math.max(best.get(run.key) ?? 0, run.covered.size));
    if (size > 0 && run.covered.size >= rules.minCoverage * size) full.set(run.key, (full.get(run.key) ?? 0) + 1);
  };
  let previousAt: number | null = null;
  for (const p of plays) {
    const key = keyOf(p);
    const at = Date.parse(p.playedAt);
    // Spotify logs a play when it ends, so after a play straight before it, the time since is how long it played.
    // After a pause that time is longer than the track, so it counts as played, as does the first play in the log.
    const skipped = previousAt !== null && at - previousAt < rules.minPlayedFraction * p.durationMs;
    previousAt = at;
    for (const run of [...open.values()]) {
      if (run.key !== key && ++run.outside > rules.maxInterruptingPlays) close(run);
    }
    const map = positions.get(key);
    if (!map) continue;
    let run = open.get(key);
    if (run && at - run.lastAt > rules.maxGapMs) { close(run); run = undefined; }
    const pos = !liveAlbums.has(key) && isLiveTrack(titleOf(p), rules.liveTrack) ? undefined : map.get(nameOf(p));
    if (run) run.outside = 0;
    if (pos === undefined || skipped) { if (run) run.lastAt = at; continue; } // a bonus or live track, or a skipped one
    if (run && (pos > run.lastPos || (pos === run.lastPos && rules.allowImmediateRepeat))) {
      run.covered.add(pos);
      run.lastPos = pos;
      run.lastAt = at;
      continue;
    }
    if (run) close(run);
    open.set(key, { key, lastPos: pos, lastAt: at, covered: new Set([pos]), outside: 0 });
  }
  for (const run of [...open.values()]) close(run);

  return [...groups.entries()].map(([key, group]) => {
    const latest = group.reduce((a, b) => (b.playedAt > a.playedAt ? b : a));
    const editions = [...new Set(group.map((p) => p.albumId))];
    const map = positions.get(key);
    return {
      id: latest.albumId, name: latest.albumName, artists: latest.albumArtists,
      editions: editions.length,
      albumType: details.get(latest.albumId)?.albumType ?? editions.map((id) => details.get(id)?.albumType).find(Boolean) ?? null,
      trackListKnown: !!map,
      plays: group.length,
      totalTracks: map ? map.size : 0,
      liveTracks: leftOut.get(key) ?? 0,
      fullListens: full.get(key) ?? 0,
      bestRun: best.get(key) ?? 0,
      lastPlayedAt: latest.playedAt,
    };
  }).sort((a, b) => b.fullListens - a.fullListens || b.bestRun / (b.totalTracks || 1) - a.bestRun / (a.totalTracks || 1) || b.plays - a.plays);
}

/** Why an album does not count, or null when it does. */
export function whyNot(a: AlbumListen, r: AlbumRules): string | null {
  if (a.albumType === 'compilation') return 'a compilation';
  const released = a.totalTracks + a.liveTracks; // as sold: a short EP does not stop counting because of its live extras
  if (a.trackListKnown && released < r.minSingleTracks) return `a release of ${released} track(s)`;
  if (!a.trackListKnown) return 'its track list has not been looked up yet';
  if (a.fullListens < r.minFullListens) return `${a.fullListens} full listen(s), needs ${r.minFullListens}`;
  return null;
}

/** How far an album has got: "2 full listen(s) in order; best run 11 of 12 tracks". */
export function progressLine(a: AlbumListen): string {
  if (!a.trackListKnown) return `${a.plays} play(s); track list not looked up yet`;
  return `${a.fullListens} full listen(s) in order; best run ${a.bestRun} of ${a.totalTracks} tracks` +
    `${a.liveTracks > 0 ? ` (${a.liveTracks} live left out)` : ''}; ${a.plays} play(s)`;
}

export const monthLabel = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'Europe/London' });

/** The artists of the albums, each once, with their most listened album. */
export function artistsOf(albums: AlbumListen[]): Omit<NewArtist, 'inDeck'>[] {
  const seen = new Map<string, Omit<NewArtist, 'inDeck'>>();
  for (const al of [...albums].sort((a, b) => b.fullListens - a.fullListens)) {
    for (const ar of al.artists) {
      // Spotify's stand-in artist for compilations: it has no genre of its own.
      if (/^various artists$/i.test(ar.name) || seen.has(ar.id)) continue;
      seen.set(ar.id, { id: ar.id, name: ar.name, album: al.name, month: monthLabel(al.lastPlayedAt) });
    }
  }
  return [...seen.values()];
}
