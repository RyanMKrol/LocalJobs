// MusicBrainz client: find an artist, and the genres MusicBrainz lists for them.
import { callService } from '../core/services.js';

const BASE = 'https://musicbrainz.org/ws/2';
// MusicBrainz asks clients to identify themselves. Set MUSICBRAINZ_USER_AGENT to add a contact.
const userAgent = () => process.env.MUSICBRAINZ_USER_AGENT ?? 'local-jobs/1.0 (personal script)';
const MIN_SCORE = 95;
// It answers 503 whenever it is busy, which is often, so a few spaced tries are normal use.
const BUSY_WAITS_MS = [3_000, 10_000, 20_000];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface MusicBrainzOptions { fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void> }

export interface ArtistGenres {
  mbid: string | null;
  /** How the artist was found. A name match is only used when exactly one artist has the name. */
  matchedBy: 'spotify-link' | 'name' | null;
  /** Most voted first. */
  genres: { name: string; count: number }[];
}

export const normaliseName = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

async function get<T>(path: string, params: Record<string, string>, o: MusicBrainzOptions): Promise<T | null> {
  const fetchFn = o.fetchFn ?? fetch;
  const url = `${BASE}/${path}?${new URLSearchParams({ ...params, fmt: 'json' })}`;
  const ask = () => callService('musicbrainz', () => fetchFn(url, {
    headers: { 'User-Agent': userAgent() }, signal: AbortSignal.timeout(30_000),
  }));
  let res = await ask();
  for (const wait of BUSY_WAITS_MS) {
    if (res.status !== 503) break;
    await (o.sleep ?? sleep)(wait);
    res = await ask();
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MusicBrainz ${path.split('/')[0]}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Many artists share a name, so the Spotify page MusicBrainz links to is tried first: it is
 * exact. The name search is the fallback, and two artists with the same name count as no match,
 * since the wrong artist's genres are worse than none.
 */
export async function fetchArtistGenres(
  artist: { id: string; name: string }, o: MusicBrainzOptions = {},
): Promise<ArtistGenres> {
  const link = await get<{ relations?: { artist?: { id: string } }[] }>(
    'url', { resource: `https://open.spotify.com/artist/${artist.id}`, inc: 'artist-rels' }, o);
  let mbid = link?.relations?.find((r) => r.artist)?.artist?.id ?? null;
  let matchedBy: ArtistGenres['matchedBy'] = mbid ? 'spotify-link' : null;

  if (!mbid) {
    const query = `artist:"${artist.name.replace(/(["\\])/g, '\\$1')}"`;
    const found = await get<{ artists?: { id: string; name: string; score: number; aliases?: { name: string }[] }[] }>(
      'artist', { query, limit: '10' }, o);
    const want = normaliseName(artist.name);
    const same = (found?.artists ?? []).filter((a) =>
      a.score >= MIN_SCORE && [a.name, ...(a.aliases ?? []).map((x) => x.name)].some((n) => normaliseName(n) === want));
    if (same.length === 1) {
      mbid = same[0].id;
      matchedBy = 'name';
    }
  }
  if (!mbid) return { mbid: null, matchedBy: null, genres: [] };

  const full = await get<{ genres?: { name: string; count: number }[] }>(`artist/${mbid}`, { inc: 'genres' }, o);
  const genres = (full?.genres ?? []).map(({ name, count }) => ({ name, count })).sort((a, b) => b.count - a.count);
  return { mbid, matchedBy, genres };
}
