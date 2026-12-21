// No real Anki: every request goes to an injected fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ankiClient } from './anki-client.js';

function fake(results: Record<string, unknown>) {
  const calls: { action: string; params: Record<string, any> }[] = [];
  const fetchFn = (async (_u: unknown, init?: RequestInit) => {
    const { action, params } = JSON.parse(String(init?.body));
    calls.push({ action, params });
    return Response.json({ result: results[action] ?? null, error: null });
  }) as typeof fetch;
  return { anki: ankiClient(fetchFn), calls };
}
const MODEL = { name: 'M', fields: ['Artist'], css: '', front: 'f', back: 'b' };

test('creates the deck and note type only when they are missing, with one template', async () => {
  const there = fake({ deckNames: ['D'], modelNames: ['M'] });
  await there.anki.ensure('D', MODEL);
  assert.deepEqual(there.calls.map((c) => c.action), ['deckNames', 'modelNames']);
  const missing = fake({ deckNames: [], modelNames: [] });
  await missing.anki.ensure('D', MODEL);
  assert.deepEqual(missing.calls.map((c) => c.action), ['deckNames', 'createDeck', 'modelNames', 'createModel']);
  assert.equal(missing.calls[3].params.cardTemplates.length, 1);
});

test('reads one field of a deck, and an empty deck needs no second call', async () => {
  const f = fake({ findNotes: [1], notesInfo: [{ fields: { Artist: { value: 'M83' } } }] });
  assert.deepEqual(await f.anki.fieldValues('Music::Genres', 'Artist'), ['M83']);
  assert.equal(f.calls[0].params.query, 'deck:"Music::Genres"');
  const empty = fake({ findNotes: [] });
  assert.deepEqual(await empty.anki.fieldValues('D', 'Artist'), []);
  assert.equal(empty.calls.length, 1);
});

test('a refused note, an Anki error and a closed Anki are all errors', async () => {
  const note = { deckName: 'D', modelName: 'M', fields: {}, tags: [] };
  await assert.rejects(fake({ addNotes: [null] }).anki.add(note), /did not add/);
  const refusing = ankiClient((async () => Response.json({ result: null, error: 'nope' })) as typeof fetch);
  await assert.rejects(refusing.sync(), /refused sync: nope/);
  const closed = ankiClient((async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch);
  await assert.rejects(closed.sync(), /did not answer/);
});
