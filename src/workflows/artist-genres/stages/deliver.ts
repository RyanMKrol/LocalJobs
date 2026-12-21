import { isWorkItemDone } from '../../../db/store.js';
import { eachItem, FatalStageError, type JobContext } from '../../../engine/index.js';
import type { AnkiClient } from '../../../services/anki-client.js';
import { normaliseName } from '../../../services/musicbrainz-client.js';
import { renderNote } from '../card.js';
import { artistGenresConfig as cfg, noteType } from '../config.js';
import type { Delivery, Store } from '../contracts.js';
import type { NewArtist, Pick } from '../types.js';
import { artistsInDeck } from './artists.js';

export const DELIVER_JOB = 'artist-genres-deliver';

export async function runDeliver(ctx: JobContext, artists: NewArtist[], picks: Store<Pick>, anki: AnkiClient): Promise<Delivery> {
  const out: Delivery = { added: [], alreadyInDeck: [], synced: null };
  // Everyone with genres chosen, whichever week that was, plus those found in the deck already.
  const items: { id: string; name: string; pick?: Pick }[] = [
    ...Object.values(picks).map((pick) => ({ id: pick.id, name: pick.name, pick })),
    ...artists.filter((a) => a.inDeck && !picks[a.id]).map(({ id, name }) => ({ id, name })),
  ];
  const todo = items.filter((i) => ctx.rootAllowed(i.id) && !isWorkItemDone(DELIVER_JOB, i.id, cfg.maxAttempts));

  let known = new Set<string>();
  if (todo.length > 0) {
    // Before the loop, so that Anki being closed fails the stage and uses up no artist's attempts.
    ctx.log(`${todo.length} artist(s) to deliver; checking the ${cfg.deck} deck`);
    await anki.ensure(cfg.deck, noteType);
    known = await artistsInDeck(anki);
  }

  try {
    await eachItem(ctx, DELIVER_JOB, items,
      { key: (i) => i.id, title: (i) => i.name, maxAttempts: cfg.maxAttempts },
      async ({ name, pick }) => {
        // Also covers a run killed between adding the card and recording it.
        if (!pick || known.has(normaliseName(name))) {
          out.alreadyInDeck.push(name);
          ctx.log('  already in the deck: recorded, nothing added');
          return { alreadyInDeck: true };
        }
        const note = renderNote(pick);
        let noteId: number;
        try {
          noteId = await anki.add(note);
        } catch (e) {
          if (e instanceof Error && /did not answer/.test(e.message)) throw new FatalStageError(e.message);
          throw e;
        }
        known.add(normaliseName(name));
        const genres = pick.picked.join(' · ');
        out.added.push({ artist: name, genres, source: `${pick.album}, ${pick.month}` });
        ctx.log(`  added: ${genres}`);
        return { genres, noteId, unverified: pick.unverified };
      });
  } finally {
    const flagged = out.added.filter((a) => Object.values(picks).some((p) => p.name === a.artist && p.unverified));
    ctx.log(`${out.added.length} card(s) added, ${out.alreadyInDeck.length} already in the deck, ${flagged.length} with genres to check` +
      (flagged.length > 0 ? `: ${flagged.map((a) => a.artist).join(', ')}` : ''));
    // Cards added before a failure should still reach the phone.
    if (out.added.length > 0) {
      try {
        await anki.sync();
        out.synced = true;
        ctx.log('synced to AnkiWeb');
      } catch (e) {
        out.synced = false;
        ctx.log(`the cards are in Anki but the sync failed, so they go up with Anki's next one: ${e instanceof Error ? e.message : String(e)}`, 'warn');
      }
    }
  }
  return out;
}
