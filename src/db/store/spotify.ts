import { db } from '../index.js';

export interface SpotifyArtistRef { id: string; name: string }

/** One play of one track, as Spotify reported it. */
export interface SpotifyPlay {
  /** ISO time in UTC, with milliseconds. */
  playedAt: string;
  trackId: string;
  trackName: string;
  artists: SpotifyArtistRef[];
  albumId: string;
  albumName: string;
  albumArtists: SpotifyArtistRef[];
  albumTotalTracks: number;
  durationMs: number;
}

/** Add plays to the log. One already there (same time, same track) is left alone. Returns how many were new. */
export function insertSpotifyPlays(plays: SpotifyPlay[]): number {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO spotify_plays
      (played_at, track_id, track_name, artists_json, album_id, album_name, album_artists_json, album_total_tracks, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return db.transaction(() => plays.reduce((n, p) => n + stmt.run(
    p.playedAt, p.trackId, p.trackName, JSON.stringify(p.artists), p.albumId, p.albumName,
    JSON.stringify(p.albumArtists), p.albumTotalTracks, p.durationMs).changes, 0)).immediate();
}

/** Every play at or after an ISO time, oldest first. */
export function listSpotifyPlaysSince(iso: string): SpotifyPlay[] {
  const rows = db.prepare('SELECT * FROM spotify_plays WHERE played_at >= ? ORDER BY played_at').all(iso) as Record<string, string | number>[];
  return rows.map((r) => ({
    playedAt: String(r.played_at),
    trackId: String(r.track_id),
    trackName: String(r.track_name),
    artists: JSON.parse(String(r.artists_json)) as SpotifyArtistRef[],
    albumId: String(r.album_id),
    albumName: String(r.album_name),
    albumArtists: JSON.parse(String(r.album_artists_json)) as SpotifyArtistRef[],
    albumTotalTracks: Number(r.album_total_tracks),
    durationMs: Number(r.duration_ms),
  }));
}

export function spotifyPlayLog(): { plays: number; first: string | null; last: string | null } {
  return db.prepare('SELECT COUNT(*) AS plays, MIN(played_at) AS first, MAX(played_at) AS last FROM spotify_plays')
    .get() as { plays: number; first: string | null; last: string | null };
}
