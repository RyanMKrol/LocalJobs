import { isWorkItemDone } from '../../../db/store.js';
import type { JobContext } from '../../../engine/index.js';
import type { AnkiClient } from '../../../services/anki-client.js';
import { normaliseName } from '../../../services/musicbrainz-client.js';
import { unescapeHtml } from '../card.js';
import { artistGenresConfig as cfg } from '../config.js';
import { artistsOf } from '../select.js';
import type { AlbumListen, NewArtist } from '../types.js';
import { DELIVER_JOB } from './deliver.js';

export async function artistsInDeck(anki: AnkiClient): Promise<Set<string>> {
  return new Set((await anki.fieldValues(cfg.deck, 'Artist')).map((v) => normaliseName(unescapeHtml(v))));
}

export async function findNewArtists(ctx: JobContext, albums: AlbumListen[], anki: AnkiClient): Promise<NewArtist[]> {
  const all = artistsOf(albums);
  const fresh = all.filter((a) => ctx.rootAllowed(a.id) && !isWorkItemDone(DELIVER_JOB, a.id, cfg.maxAttempts));
  ctx.log(`${all.length} artist(s) on those albums, ${fresh.length} without a card on record`);
  // With no one new there is no need for Anki to be open.
  if (fresh.length === 0) return [];
  const known = await artistsInDeck(anki);
  return fresh.map((a) => {
    const inDeck = known.has(normaliseName(a.name));
    ctx.log(`  ${a.name}: from "${a.album}"${inDeck ? ', already in the Anki deck' : ''}`);
    return { ...a, inDeck };
  });
}
