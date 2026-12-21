// Which albums were really listened to, and which artists that brings in. Pure functions.
import type { SpotifyPlay } from '../../db/store.js';
import type { AlbumListen, NewArtist } from './types.js';

export interface AlbumRules { minListens: number; singleTrackRatio: number }

/** Every album in the plays, most listened first. */
export function countAlbums(plays: SpotifyPlay[]): AlbumListen[] {
  const byAlbum = new Map<string, SpotifyPlay[]>();
  for (const p of plays) byAlbum.set(p.albumId, [...(byAlbum.get(p.albumId) ?? []), p]);
  return [...byAlbum.values()].map((group) => {
    const perTrack = new Map<string, number>();
    for (const p of group) perTrack.set(p.trackId, (perTrack.get(p.trackId) ?? 0) + 1);
    const latest = group.reduce((a, b) => (b.playedAt > a.playedAt ? b : a));
    const totalTracks = latest.albumTotalTracks;
    return {
      id: latest.albumId, name: latest.albumName, artists: latest.albumArtists,
      plays: group.length, totalTracks,
      listens: totalTracks > 0 ? group.length / totalTracks : 0,
      topTrackShare: Math.max(...perTrack.values()) / group.length,
      lastPlayedAt: latest.playedAt,
    };
  }).sort((a, b) => b.listens - a.listens);
}

/** Why an album does not count, or null when it does. */
export function whyNot(a: AlbumListen, r: AlbumRules): string | null {
  if (a.totalTracks <= 0) return 'Spotify gave no track count';
  if (a.listens < r.minListens) return `${a.listens.toFixed(1)} listens, needs ${r.minListens}`;
  if (a.topTrackShare >= r.singleTrackRatio) return `one track is ${Math.round(a.topTrackShare * 100)}% of its plays`;
  return null;
}

export const monthLabel = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'Europe/London' });

/** The artists of the albums, each once, with their most listened album. */
export function artistsOf(albums: AlbumListen[]): Omit<NewArtist, 'inDeck'>[] {
  const seen = new Map<string, Omit<NewArtist, 'inDeck'>>();
  for (const al of [...albums].sort((a, b) => b.listens - a.listens)) {
    for (const ar of al.artists) {
      // Spotify's stand-in artist for compilations: it has no genre of its own.
      if (/^various artists$/i.test(ar.name) || seen.has(ar.id)) continue;
      seen.set(ar.id, { id: ar.id, name: ar.name, album: al.name, month: monthLabel(al.lastPlayedAt) });
    }
  }
  return [...seen.values()];
}
