import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../../engine/index.js';
import { collectionLibrary } from '../contracts.js';
import { runList } from './list.js';

const ctx = (): JobContext => ({ log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true });
const films = async () => [{ ratingKey: 1, title: 'Saw', year: 2004, Guid: [{ id: 'tmdb://176' }], Director: [{ tag: 'James Wan' }] }, { ratingKey: 2, title: 'Home Video' }];
const collections = async () => [{ ratingKey: 9, title: 'Saw', childCount: '1' }];
const children = async () => [{ ratingKey: 1 }];

test('list: films with their ids and directors, collections with their films', async () => {
  const v = await runList(ctx(), { now: new Date('2026-12-28T09:30:00Z'), films, collections, children });
  assert.deepEqual(v.films, [{ ratingKey: '1', title: 'Saw', year: 2004, tmdbId: 176, directors: ['James Wan'] }, { ratingKey: '2', title: 'Home Video', year: null, tmdbId: null, directors: [] }]);
  assert.deepEqual(v.collections, [{ ratingKey: '9', title: 'Saw', films: ['1'] }]);
  assert.equal(collectionLibrary.check(v).ok, true);
});

test('list: an empty or short answer from Plex fails instead of looking like missing films', async () => {
  await assert.rejects(() => runList(ctx(), { films: async () => [], collections, children }), /no films/);
  await assert.rejects(() => runList(ctx(), { films, collections: async () => [], children }), /no collections/);
  await assert.rejects(() => runList(ctx(), { films, collections: async () => [{ ratingKey: 9, title: 'Saw', childCount: 10 }], children }), /holds 10 film\(s\) but listed 1/);
});
