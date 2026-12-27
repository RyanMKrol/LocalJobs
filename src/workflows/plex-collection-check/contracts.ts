// The data the stages hand to each other.
//
//   plex-collections-list ──library──▶ plex-collections-match ──suggestions──▶ plex-collections-notify ──▶ report, digest
import { fileArtifact, fromChecks, inlineArtifact, jsonArtifact } from '../../engine/index.js';
import type { LibraryFile, SuggestionsFile } from './types.js';

const named = (title: string, year: number | null) => `${title}${year ? ` (${year})` : ''}`;

export const collectionLibrary = jsonArtifact<LibraryFile>({
  key: 'plex-collection-library',
  description: 'Every film in the Plex film library, and every film collection with the films in it.',
  check: (v) => {
    const known = new Set((v?.films ?? []).map((f) => f.ratingKey));
    const stray = (v?.collections ?? []).flatMap((c) => c.films).filter((k) => !known.has(k)).length;
    return fromChecks([
      { label: 'Has films', ok: (v?.films?.length ?? 0) > 0, actual: `${v?.films?.length ?? 0} film(s)` },
      { label: 'Has collections', ok: (v?.collections?.length ?? 0) > 0, actual: `${v?.collections?.length ?? 0} collection(s)` },
      { label: 'Some films have a TMDB id', ok: (v?.films ?? []).some((f) => f.tmdbId != null), actual: `${(v?.films ?? []).filter((f) => f.tmdbId != null).length} with an id` },
      { label: 'Every film in a collection is in the library', ok: stray === 0, actual: `${stray} not in the library` },
    ]);
  },
  summary: (v) => `${v.films.length} film(s), ${v.collections.length} collection(s)`,
  items: (v) => v.collections.map((c) => ({ id: c.ratingKey, title: c.title, fields: [{ label: 'Films', value: String(c.films.length) }] })),
});

export const collectionSuggestions = jsonArtifact<SuggestionsFile>({
  key: 'plex-collection-suggestions',
  description: 'Every film that looks like it belongs in a collection it is not in, and why. Empty when the collections are up to date.',
  check: (v) => {
    const bad = (v?.suggestions ?? []).filter((s) => !s.collection || !s.reason || typeof s.tmdbId !== 'number').length;
    return fromChecks([
      { label: 'Has the suggestions list', ok: Array.isArray(v?.suggestions), actual: `${v?.suggestions?.length ?? 'no'} suggestion(s)` },
      { label: 'Each names a collection, a film and a reason', ok: bad === 0, actual: `${bad} incomplete` },
      { label: 'Checked at least one collection', ok: (v?.collectionsChecked ?? 0) > 0, actual: `${v?.collectionsChecked ?? 0} checked` },
    ]);
  },
  summary: (v) => `${v.suggestions.length} suggestion(s) across ${v.collectionsChecked} collection(s)`,
  items: (v) => v.suggestions.map((s) => ({
    id: `${s.collectionKey}::${s.tmdbId}`, title: named(s.title, s.year), subtitle: s.collection, fields: [{ label: 'Why', value: s.reason }],
  })),
});

export const collectionReport = fileArtifact({
  key: 'plex-collection-report',
  description: 'The current suggestions as markdown, grouped by collection. Rewritten every run.',
  format: 'markdown',
  check: (f) => fromChecks([{ label: 'the report has content', ok: f.bytes > 0, actual: `${f.bytes} bytes` }]),
});

export interface CollectionDigest {
  /** Suggestions this run told the owner about for the first time. */
  announced: number;
  alreadyAnnounced: number;
  titles: string[];
}

export const collectionDigest = inlineArtifact<CollectionDigest>({
  key: 'plex-collection-digest',
  description: 'What this run announced: how many suggestions were new, and how many had been announced before.',
  check: (v) => fromChecks([{ label: 'has counts', ok: typeof v?.announced === 'number', actual: `${v?.announced} announced` }]),
  summary: (v) => `${v.announced} announced, ${v.alreadyAnnounced} already announced`,
});
