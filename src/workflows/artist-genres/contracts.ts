// The data the artist-genres stages hand to each other.
//
//   albums ──▶ artists ──▶ candidates ──▶ pick ──picks──▶ deliver
//                 └────────────artists────────────────────▲
//
// Albums and artists are made afresh each run. Candidates and picks are stores that grow, so
// an artist whose card could not be added one week is still there the next.
import { fromChecks, inlineArtifact, jsonArtifact } from '../../engine/index.js';
import type { AlbumListen, Candidate, NewArtist, Pick } from './types.js';

export type Store<T> = Record<string, T>;
const listCheck = (v: unknown, what: string) =>
  fromChecks([{ label: `a list of ${what}`, ok: Array.isArray(v), actual: Array.isArray(v) ? `${v.length} ${what}` : 'not a list' }]);
const isStore = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const listenedAlbums = jsonArtifact<AlbumListen[]>({
  key: 'listened-albums',
  description: 'The albums played through at least twice in the last 30 days, not counting one song on repeat.',
  check: (v) => listCheck(v, 'albums'),
  summary: (v) => `${v.length} album(s)`,
  items: (v) => v.map((a) => ({
    id: a.id, title: a.name, subtitle: a.artists.map((x) => x.name).join(', '),
    fields: [{ label: 'Listens', value: a.listens.toFixed(1) }, { label: 'Plays', value: String(a.plays) }],
  })),
});

export const newArtists = jsonArtifact<NewArtist[]>({
  key: 'new-artists',
  description: 'The artists of those albums that do not have a genre card recorded yet.',
  check: (v) => listCheck(v, 'artists'),
  summary: (v) => `${v.length} artist(s)`,
  items: (v) => v.map((a) => ({ id: a.id, title: a.name, subtitle: `${a.album}, ${a.month}` })),
});

export const genreCandidates = jsonArtifact<Store<Candidate>>({
  key: 'genre-candidates',
  description: 'What MusicBrainz lists as each artist\'s genres, and how the artist was found there.',
  check: (v) => {
    const bad = isStore(v) ? Object.values(v).filter((c) => !c.name || !Array.isArray(c.genres)) : [];
    return fromChecks([{ label: 'every artist has a name and a genre list', ok: isStore(v) && bad.length === 0, actual: isStore(v) ? `${bad.length} without` : 'not an object' }]);
  },
  summary: (v) => `${Object.keys(v).length} artist(s)`,
  items: (v) => Object.values(v).map((c) => ({
    id: c.id, title: c.name, fields: [{ label: 'Genres', value: c.genres.map((g) => g.name).join(', ') || 'none listed' }],
  })),
});

export const genrePicks = jsonArtifact<Store<Pick>>({
  key: 'genre-picks',
  description: 'The three genres chosen for each artist, broad to specific, with the candidates they came from.',
  check: (v) => {
    const bad = isStore(v) ? Object.values(v).filter((p) => p.picked?.length !== 3) : [];
    return fromChecks([{ label: 'every artist has exactly three genres', ok: isStore(v) && bad.length === 0, actual: isStore(v) ? `${bad.length} without` : 'not an object' }]);
  },
  summary: (v) => `${Object.keys(v).length} artist(s)`,
  items: (v) => Object.values(v).map((p) => ({
    id: p.id, title: p.name,
    fields: [{ label: 'Genres', value: p.picked.join(' · ') }, ...(p.unverified ? [{ label: 'Note', value: 'not all from MusicBrainz' }] : [])],
  })),
});

export interface Delivery { added: { artist: string; genres: string; source: string }[]; alreadyInDeck: string[]; synced: boolean | null }

export const delivery = inlineArtifact<Delivery>({
  key: 'genre-cards',
  description: 'The cards this run added to Anki.',
  check: (v) => listCheck(v?.added, 'cards'),
  summary: (v) => `${v.added.length} card(s) added${v.synced === false ? ', not synced yet' : ''}`,
  items: (v) => v.added.map((c) => ({ id: c.artist, title: c.artist, fields: [{ label: 'Genres', value: c.genres }, { label: 'From', value: c.source }] })),
});
