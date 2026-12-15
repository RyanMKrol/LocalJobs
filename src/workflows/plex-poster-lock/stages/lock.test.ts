import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../../engine/index.js';
import type { PosterItem } from '../../plex-posters/types.js';
import { lockResult } from '../contracts.js';
import { runLock } from './lock.js';

const ctx = (): JobContext => ({ log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true });
const film = (key: string, locked: boolean | null, over: Partial<PosterItem> = {}): PosterItem => ({
  type: 'movie', ratingKey: key, guid: `plex://movie/${key}`, sectionId: '4', sectionTitle: 'Films', title: `Film ${key}`, year: '1999', thumb: `/library/metadata/${key}/thumb/1`, locked, ...over,
});

/** A Plex that remembers its locks, except for the keys it silently ignores. */
function plex(items: PosterItem[], opts: { ignores?: string[]; throws?: string[] } = {}) {
  const sent: string[] = [];
  const locks = new Map(items.map((i) => [i.ratingKey, i.locked === true]));
  return {
    sent,
    deps: {
      list: async () => ({ items: items.map((i) => ({ ...i, locked: i.locked == null ? i.locked : locks.get(i.ratingKey)! })) }),
      lock: async (i: PosterItem) => {
        sent.push(i.ratingKey);
        if (opts.throws?.includes(i.ratingKey)) throw new Error('Plex HTTP 500');
        if (!opts.ignores?.includes(i.ratingKey)) locks.set(i.ratingKey, true);
      },
      readLocks: async (keys: string[]) => new Map(keys.map((k) => [k, locks.get(k)!])),
    },
  };
}

test('lock: locks only what is unlocked, in looked-after libraries, with a poster; a second run does nothing', async () => {
  const p = plex([film('1', true), film('2', false), film('3', false, { sectionId: '6', sectionTitle: 'Downloadable Library' }), film('4', false, { thumb: null })]);
  const r = await runLock(ctx(), { maxPerRun: 200, ...p.deps });
  assert.deepEqual(p.sent, ['2']);
  assert.deepEqual([r.checked, r.alreadyLocked, r.locked.map((l) => l.label), r.failed.length], [2, 1, ['Film 2 (1999)'], 0]);
  assert.equal(lockResult.check(r).ok, true);
  const again = await runLock(ctx(), { maxPerRun: 200, ...p.deps });
  assert.deepEqual(p.sent, ['2']);
  assert.deepEqual([again.alreadyLocked, again.locked.length], [2, 0]);
});

test('lock: far more unlocked than usual locks NOTHING (a rebuilt database shows default posters)', async () => {
  const p = plex(Array.from({ length: 6 }, (_, i) => film(String(i + 1), false)));
  await assert.rejects(() => runLock(ctx(), { maxPerRun: 5, ...p.deps }), /6 posters are not locked, more than the 5.*Nothing was locked/);
  assert.deepEqual(p.sent, []);
  assert.equal((await runLock(ctx(), { maxPerRun: 6, ...p.deps })).locked.length, 6);
});

test('lock: an unknown lock, or an empty library, stops it before anything changes', async () => {
  const p = plex([film('1', null), film('2', false)]);
  await assert.rejects(() => runLock(ctx(), { maxPerRun: 5, ...p.deps }), /did not say whether 1 poster.*Nothing was locked/);
  assert.deepEqual(p.sent, []);
  await assert.rejects(() => runLock(ctx(), { maxPerRun: 5, ...plex([]).deps }), /No title with a poster/);
});

test('lock: believes what Plex says afterwards, not the 200 it answered, and one failure does not stop the rest', async () => {
  const p = plex([film('1', false), film('2', false), film('3', false)], { ignores: ['1'], throws: ['2'] });
  const r = await runLock(ctx(), { maxPerRun: 5, ...p.deps });
  assert.deepEqual(p.sent, ['1', '2', '3']);
  assert.deepEqual(r.locked.map((l) => l.ratingKey), ['3']);
  assert.deepEqual(r.failed.map((f) => `${f.ratingKey}: ${f.error}`), ['1: Plex accepted the request but the poster is still not locked', '2: Plex HTTP 500']);
  assert.equal(lockResult.check(r).ok, true);
});
