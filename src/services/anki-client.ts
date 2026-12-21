// AnkiConnect client: only the handful of actions the workflows need. Nothing here can edit or
// delete an existing note, deck or note type.
import { callService } from '../core/services.js';

const URL = 'http://127.0.0.1:8765';

export interface AnkiNote { deckName: string; modelName: string; fields: Record<string, string>; tags: string[] }
export interface AnkiModel { name: string; fields: string[]; css: string; front: string; back: string }

export interface AnkiClient {
  /** The value of one field on every note in a deck (and its subdecks). A missing deck is empty. */
  fieldValues(deck: string, field: string): Promise<string[]>;
  /** Create the deck and the note type if they are not there. An existing one is left alone. */
  ensure(deck: string, model: AnkiModel): Promise<void>;
  /** Add one note and return its id. */
  add(note: AnkiNote): Promise<number>;
  sync(): Promise<void>;
}

export function ankiClient(fetchFn: typeof fetch = fetch): AnkiClient {
  async function call<T>(action: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    let body: { result: T; error: string | null };
    try {
      const res = await callService('anki', () => fetchFn(URL, {
        method: 'POST', body: JSON.stringify({ action, version: 6, params }), signal: AbortSignal.timeout(timeoutMs),
      }));
      body = (await res.json()) as typeof body;
    } catch (e) {
      throw new Error(`Anki did not answer (${action}): is it open? ${e instanceof Error ? e.message : String(e)}`);
    }
    if (body.error) throw new Error(`Anki refused ${action}: ${body.error}`);
    return body.result;
  }

  return {
    async fieldValues(deck, field) {
      const ids = await call<number[]>('findNotes', { query: `deck:"${deck}"` });
      if (ids.length === 0) return [];
      const notes = await call<{ fields?: Record<string, { value: string }> }[]>('notesInfo', { notes: ids });
      return notes.map((n) => n.fields?.[field]?.value).filter((v): v is string => typeof v === 'string');
    },
    async ensure(deck, model) {
      if (!(await call<string[]>('deckNames')).includes(deck)) await call('createDeck', { deck });
      if (!(await call<string[]>('modelNames')).includes(model.name)) {
        await call('createModel', {
          modelName: model.name, inOrderFields: model.fields, css: model.css, isCloze: false,
          cardTemplates: [{ Name: 'Card 1', Front: model.front, Back: model.back }],
        });
      }
    },
    async add(note) {
      const [id] = await call<(number | null)[]>('addNotes', {
        notes: [{ ...note, options: { allowDuplicate: false, duplicateScope: 'deck', duplicateScopeOptions: { deckName: note.deckName } } }],
      });
      if (!id) throw new Error('Anki did not add the note');
      return id;
    },
    // A sync talks to AnkiWeb, so it can take a while.
    sync: () => call('sync', {}, 120_000),
  };
}
