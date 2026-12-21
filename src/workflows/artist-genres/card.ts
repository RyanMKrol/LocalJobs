import type { AnkiNote } from '../../services/anki-client.js';
import { artistGenresConfig as cfg, noteType } from './config.js';
import type { Pick } from './types.js';

// Anki fields are HTML.
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const unescapeHtml = (s: string) =>
  s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&amp;/g, '&');

export function renderNote(p: Pick): AnkiNote {
  return {
    deckName: cfg.deck,
    modelName: noteType.name,
    fields: {
      Artist: escapeHtml(p.name),
      Genres: escapeHtml(p.picked.join(' · ')),
      Source: escapeHtml(`${p.album}, ${p.month}`),
    },
    tags: p.unverified ? [cfg.unverifiedTag] : [],
  };
}
