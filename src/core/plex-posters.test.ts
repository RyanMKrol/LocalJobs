// Poster locks: reading them in batches, and never locking more than was asked for.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ignoredPosterLibraries, isIgnoredLibrary, lockPoster, lockPosterByKey, readPosterLocks, selectedPosterKey, type PosterGetter } from './plex-posters.js';

const answer = (v: unknown): PosterGetter => async <T>() => v as T;

test('readPosterLocks: asks in batches; only a lock on the poster counts; a title Plex leaves out is missing, not unlocked', async () => {
  const keys = Array.from({ length: 70 }, (_, i) => String(i + 1));
  const paths: string[] = [];
  const get: PosterGetter = async <T>(path: string) => {
    paths.push(path);
    const ids = path.split('/').pop()!.split(',').filter((k) => k !== '70');
    return { MediaContainer: { Metadata: ids.map((k) => ({ ratingKey: k, Field: k === '1' ? [{ name: 'thumb', locked: true }] : k === '2' ? [{ name: 'art', locked: true }] : undefined })) } } as T;
  };
  const locks = await readPosterLocks(keys, { get });
  assert.equal(paths.length, 3);
  assert.deepEqual([locks.get('1'), locks.get('2'), locks.get('3'), locks.get('70')], [true, false, false, undefined]);
});

test('readPosterLocks: a failed batch is thrown, or handed to onError while the rest carry on', async () => {
  const keys = Array.from({ length: 40 }, (_, i) => String(i + 1));
  const get: PosterGetter = async <T>(path: string) => {
    if (path.includes('/1,')) throw new Error('Plex HTTP 500');
    return { MediaContainer: { Metadata: [{ ratingKey: '31' }] } } as T;
  };
  await assert.rejects(() => readPosterLocks(keys, { get }), /HTTP 500/);
  const lost: string[] = [];
  const locks = await readPosterLocks(keys, { get, onError: (_e, k) => lost.push(...k) });
  assert.equal(lost.length, 30);
  assert.equal(locks.get('31'), false);
});

test('lockPoster: names the kind, the one title and the lock, and refuses anything that could widen to the whole library', async () => {
  const sent: [string, Record<string, string>][] = [];
  const put = async (path: string, params: Record<string, string>) => { sent.push([path, params]); };
  await lockPoster({ ratingKey: '62457', type: 'season', sectionId: '5' }, put);
  assert.deepEqual(sent, [['/library/sections/5/all', { type: '3', id: '62457', 'thumb.locked': '1' }]]);
  for (const bad of [{ ratingKey: '', type: 'movie', sectionId: '4' }, { ratingKey: '1', type: 'episode', sectionId: '5' }, { ratingKey: '1', type: 'movie', sectionId: '' }, { ratingKey: '1,2', type: 'movie', sectionId: '4' }]) {
    await assert.rejects(() => lockPoster(bad, put), /cannot lock a poster/);
  }
  assert.equal(sent.length, 1);
});

test('lockPosterByKey: finds the kind and library itself, skips an episode and a poster already locked', async () => {
  const sent: string[] = [];
  const put = async (path: string, params: Record<string, string>) => { sent.push(`${path} ${params.type} ${params.id}`); };
  const item = (over: object) => answer({ MediaContainer: { librarySectionID: 5, Metadata: [{ ratingKey: '9', type: 'season', ...over }] } });
  assert.equal(await lockPosterByKey('9', { get: item({}), put }), true);
  assert.equal(await lockPosterByKey('9', { get: item({ type: 'episode' }), put }), false);
  assert.equal(await lockPosterByKey('9', { get: item({ Field: [{ name: 'thumb', locked: true }] }), put }), true);
  assert.deepEqual(sent, ['/library/sections/5/all 3 9']);
  await assert.rejects(() => lockPosterByKey('9', { get: answer({ MediaContainer: {} }), put }), /no item 9/);
});

test('selectedPosterKey: the selected entry, or null', async () => {
  assert.equal(await selectedPosterKey('1', answer({ MediaContainer: { Metadata: [{ ratingKey: 'metadata://posters/a' }, { ratingKey: 'upload://posters/b', selected: true }] } })), 'upload://posters/b');
  assert.equal(await selectedPosterKey('1', answer({ MediaContainer: {} })), null);
});

test('ignored libraries: Downloadable Library by default, the environment replaces it, empty means none', () => {
  const saved = process.env.PLEX_POSTER_IGNORE_LIBRARIES;
  try {
    delete process.env.PLEX_POSTER_IGNORE_LIBRARIES;
    assert.equal(isIgnoredLibrary('Downloadable Library'), true);
    assert.equal(isIgnoredLibrary('TV shows'), false);
    process.env.PLEX_POSTER_IGNORE_LIBRARIES = 'Kids, Other ';
    assert.deepEqual(ignoredPosterLibraries(), ['kids', 'other']);
    process.env.PLEX_POSTER_IGNORE_LIBRARIES = '';
    assert.equal(isIgnoredLibrary('Downloadable Library'), false);
  } finally {
    if (saved === undefined) delete process.env.PLEX_POSTER_IGNORE_LIBRARIES;
    else process.env.PLEX_POSTER_IGNORE_LIBRARIES = saved;
  }
});
