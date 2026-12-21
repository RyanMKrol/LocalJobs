import type { SpotifyArtistRef } from '../../db/store.js';
import type { ArtistGenres } from '../../services/musicbrainz-client.js';

export interface AlbumListen {
  id: string;
  name: string;
  artists: SpotifyArtistRef[];
  plays: number;
  totalTracks: number;
  /** plays / totalTracks */
  listens: number;
  /** The share of the plays that went to the most played track. */
  topTrackShare: number;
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
