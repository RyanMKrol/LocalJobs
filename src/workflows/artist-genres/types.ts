import type { SpotifyArtistRef } from '../../db/store.js';
import type { ArtistGenres } from '../../services/musicbrainz-client.js';

export interface AlbumListen {
  id: string;
  name: string;
  artists: SpotifyArtistRef[];
  /** How many editions (deluxe, remaster, ...) were merged into this one. */
  editions: number;
  /** album, single (EPs too) or compilation, as Spotify files it. Null until the poll has looked it up. */
  albumType: string | null;
  /** Whether the poll has looked up the album's track list. */
  trackListKnown: boolean;
  plays: number;
  /** The smallest edition's track count, from its track list, without its live tracks unless it is a live album.
   *  0 until the list has been looked up. */
  totalTracks: number;
  /** How many live tracks were left out of `totalTracks`. */
  liveTracks: number;
  /** In-order runs through the album that covered enough of it: see `countAlbums` in select.ts. */
  fullListens: number;
  /** The most tracks any one in-order run covered. */
  bestRun: number;
  lastPlayedAt: string;
}

export interface NewArtist {
  /** Spotify artist id: the key in every ledger of this workflow. */
  id: string;
  name: string;
  /** The album that brought the artist in, and the month it was last played ("Dec 2026"). */
  album: string;
  month: string;
  /** Already on a card although the ledger does not know (after a reset): recorded, not added again. */
  inDeck: boolean;
}

export type Candidate = Omit<NewArtist, 'inDeck'> & ArtistGenres;

export interface Pick extends Candidate {
  /** Exactly three, broad to specific. */
  picked: string[];
  /** True when any of the three is not in MusicBrainz's list for the artist. */
  unverified: boolean;
}
