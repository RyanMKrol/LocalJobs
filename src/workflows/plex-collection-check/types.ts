export interface Film {
  ratingKey: string;
  title: string;
  year: number | null;
  tmdbId: number | null;
  directors: string[];
}

export interface Collection {
  ratingKey: string;
  title: string;
  /** ratingKeys of the films in it. */
  films: string[];
}

export interface LibraryFile {
  generatedAt: string;
  section: string;
  films: Film[];
  collections: Collection[];
}

/** What the match needs from TMDB's `/movie/{id}`. */
export interface TmdbFilm {
  belongs_to_collection?: { id: number; name: string } | null;
  production_companies?: { id: number; name: string }[];
}

/** One film that looks like it belongs in one collection. */
export interface Suggestion {
  collectionKey: string;
  collection: string;
  tmdbId: number;
  title: string;
  year: number | null;
  /** Why it looks like it belongs, in plain words. */
  reason: string;
}

export interface SuggestionsFile {
  generatedAt: string;
  collectionsChecked: number;
  filmsChecked: number;
  /** Films with no TMDB id, or that TMDB does not know, which were matched by title and director only. */
  filmsWithoutTmdb: string[];
  suggestions: Suggestion[];
  /** Names in rules.ts that no collection in Plex has (renamed or deleted). */
  unmatchedRules: string[];
}
