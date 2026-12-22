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

/**
 * How many times the album was played from start to finish: the play count that at least
 * `coverage` of its tracks have reached. Ten plays of one song are not a listen of the album, and
 * one or two skipped tracks do not undo one. `counts` holds the plays of each track that was
 * played at all; the others count as 0.
 */
export function fullListens(counts: number[], totalTracks: number, coverage: number): number {
  if (totalTracks <= 0) return 0;
  const sorted = [...counts].sort((a, b) => b - a);
  return sorted[Math.ceil(coverage * totalTracks) - 1] ?? 0;
}

/**
 * Every album in the plays, most listened first. Editions of one record by the same artist (a
 * deluxe, a remaster) are one album. It is measured against the smallest edition's real track
 * list (`details`, which the poll fetches once per album), so bonus tracks never stand in the way
 * of a full listen, and plays of tracks not on that list are not counted. A track is matched by its
 * id within an edition and by its name across editions. Until an album's track list is known, its
 * played tracks are counted against Spotify's track count alone.
 */
export function countAlbums(plays: SpotifyPlay[], coverage: number, details: Map<string, SpotifyAlbum> = new Map()): AlbumListen[] {
  const groups = new Map<string, SpotifyPlay[]>();
  for (const p of plays) {
    const key = `${p.albumArtists[0]?.id ?? ''}|${baseTitle(p.albumName)}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups.values()].map((group) => {
    const latest = group.reduce((a, b) => (b.playedAt > a.playedAt ? b : a));
    const editions = [...new Set(group.map((p) => p.albumId))];
    const known = editions.map((id) => details.get(id)).filter((d): d is SpotifyAlbum => !!d && d.tracks.length > 0);
    const smallest = known.length > 0 ? known.reduce((a, b) => (b.tracks.length < a.tracks.length ? b : a)) : null;
    // A track's name, without edition markings: from the edition's own list when the id is on it.
    const nameOf = (p: SpotifyPlay) =>
      baseTitle(details.get(p.albumId)?.tracks.find((t) => t.id === p.trackId)?.name ?? p.trackName) || p.trackId;
    const perTrack = new Map<string, number>(smallest ? smallest.tracks.map((t) => [baseTitle(t.name) || t.id, 0]) : []);
    for (const p of group) {
      const track = nameOf(p);
      if (smallest && !perTrack.has(track)) continue; // a bonus track, or not on the album at all
      perTrack.set(track, (perTrack.get(track) ?? 0) + 1);
    }
    const sizes = [...new Set(group.map((p) => p.albumTotalTracks))].filter((n) => n > 0);
    const totalTracks = smallest ? perTrack.size : sizes.length > 0 ? Math.min(...sizes) : 0;
    const trackPlays = [...perTrack.values()].sort((a, b) => b - a);
    return {
      id: latest.albumId, name: latest.albumName, artists: latest.albumArtists,
      editions: editions.length,
      albumType: details.get(latest.albumId)?.albumType ?? known[0]?.albumType ?? null,
      trackListKnown: !!smallest,
      plays: group.length, totalTracks, trackPlays,
      fullListens: fullListens(trackPlays, totalTracks, coverage),
      lastPlayedAt: latest.playedAt,
    };
  }).sort((a, b) => b.fullListens - a.fullListens || b.plays - a.plays);
}

/** Why an album does not count, or null when it does. */
export function whyNot(a: AlbumListen, r: AlbumRules): string | null {
  if (a.albumType === 'compilation') return 'a compilation';
  if (a.albumType === 'single' && a.totalTracks < r.minSingleTracks) return `a single of ${a.totalTracks} track(s)`;
  if (a.totalTracks <= 0) return 'Spotify gave no track count';
  if (a.fullListens < r.minFullListens) return `${a.fullListens} full listen(s), needs ${r.minFullListens}`;
  return null;
}

/** How far each album has got, track by track: "tracks with 1+/2+/3+/4+/5+ plays: 12/12/9/2/0 of 12". */
export function coverageLine(a: AlbumListen, upTo: number): string {
  const levels = Array.from({ length: upTo }, (_, i) => a.trackPlays.filter((n) => n > i).length);
  const of = `${a.totalTracks}${a.trackListKnown ? '' : ', track list not fetched yet'}`;
  return `tracks with ${levels.map((_, i) => `${i + 1}+`).join('/')} plays: ${levels.join('/')} of ${of}`;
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
