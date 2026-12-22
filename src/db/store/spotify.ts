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
  /** Where it was played from (album, playlist, artist, ...) and its Spotify URI. Null when Spotify gave none. */
  contextType?: string | null;
  contextUri?: string | null;
}

/** Add plays to the log. One already there (same time, same track) is left alone. Returns how many were new. */
export function insertSpotifyPlays(plays: SpotifyPlay[]): number {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO spotify_plays
      (played_at, track_id, track_name, artists_json, album_id, album_name, album_artists_json, album_total_tracks, duration_ms, context_type, context_uri)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return db.transaction(() => plays.reduce((n, p) => n + stmt.run(
    p.playedAt, p.trackId, p.trackName, JSON.stringify(p.artists), p.albumId, p.albumName,
    JSON.stringify(p.albumArtists), p.albumTotalTracks, p.durationMs, p.contextType ?? null, p.contextUri ?? null).changes, 0)).immediate();
}

/** Every play at or after an ISO time, oldest first. An empty string gives the whole log. */
export function listSpotifyPlaysSince(iso: string): SpotifyPlay[] {
  const rows = db.prepare('SELECT * FROM spotify_plays WHERE played_at >= ? ORDER BY played_at').all(iso) as Record<string, string | number | null>[];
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
    contextType: r.context_type === null ? null : String(r.context_type),
    contextUri: r.context_uri === null ? null : String(r.context_uri),
  }));
}

export function spotifyPlayLog(): { plays: number; first: string | null; last: string | null } {
  return db.prepare('SELECT COUNT(*) AS plays, MIN(played_at) AS first, MAX(played_at) AS last FROM spotify_plays')
    .get() as { plays: number; first: string | null; last: string | null };
}

/** An album as Spotify describes it, with every track, played or not. */
export interface SpotifyAlbum {
  id: string;
  name: string;
  /** album, single (Spotify files EPs as singles) or compilation. Null: Spotify no longer has it. */
  albumType: string | null;
  totalTracks: number;
  artists: SpotifyArtistRef[];
  /** In album order. `disc` and `number` are missing on albums looked up before 22 December 2026. */
  tracks: SpotifyAlbumTrack[];
}

export interface SpotifyAlbumTrack { id: string; name: string; disc?: number; number?: number }

export function saveSpotifyAlbums(albums: SpotifyAlbum[], now = new Date()): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO spotify_albums (album_id, name, album_type, total_tracks, artists_json, tracks_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    for (const a of albums) {
      stmt.run(a.id, a.name, a.albumType, a.totalTracks, JSON.stringify(a.artists), JSON.stringify(a.tracks), now.toISOString());
    }
  }).immediate();
}

/**
 * Albums in the play log that have not been looked up yet, most recently played first, then those
 * looked up before track positions were kept (December 2026), which are looked up again.
 */
export function spotifyAlbumsToFetch(limit: number): string[] {
  return (db.prepare(`
    SELECT p.album_id FROM spotify_plays p LEFT JOIN spotify_albums a ON a.album_id = p.album_id
    WHERE a.album_id IS NULL OR (a.album_type IS NOT NULL AND a.tracks_json NOT LIKE '%"number"%')
    GROUP BY p.album_id ORDER BY (a.album_id IS NOT NULL), MAX(p.played_at) DESC LIMIT ?`).all(limit) as { album_id: string }[]).map((r) => r.album_id);
}

export function listSpotifyAlbums(): Map<string, SpotifyAlbum> {
  const rows = db.prepare('SELECT * FROM spotify_albums').all() as Record<string, string | number | null>[];
  return new Map(rows.map((r) => [String(r.album_id), {
    id: String(r.album_id), name: String(r.name), albumType: r.album_type === null ? null : String(r.album_type),
    totalTracks: Number(r.total_tracks), artists: JSON.parse(String(r.artists_json)) as SpotifyArtistRef[],
    tracks: JSON.parse(String(r.tracks_json)) as SpotifyAlbumTrack[],
  }]));
}
