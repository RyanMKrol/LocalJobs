// The signs of a file that is still downloading, on names and folders seen in the real library.
import assert from 'node:assert/strict';
import { mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseMinAgeDays } from './config.js';
import { folderChecker, holesIn, releaseFolder, unfinishedInFolder, unfinishedSign } from './downloading.js';
import { realReadFs } from './lib.js';
import { makeMemFs } from './memfs.js';

const DAY = 86_400_000;
const rule = { minAgeMs: 7 * DAY, now: 100 * DAY };

test('a recent change, an unfinished name and an unreadable date all count; an old file does not', () => {
  assert.equal(unfinishedSign('/lib/a.mkv', 92 * DAY, rule), null);
  assert.match(unfinishedSign('/lib/a.mkv', 94 * DAY, rule)!, /changed 6\.0 day/);
  assert.match(unfinishedSign('/lib/a.mkv', 101 * DAY, rule)!, /changed/, 'a clock ahead of ours');
  assert.ok(unfinishedSign('/lib/a.mkv', NaN, rule));
  assert.ok(unfinishedSign('/lib/a.mkv', 0, { ...rule, minAgeMs: NaN }));
  assert.match(unfinishedSign('/lib/a.mkv.!qB', 0, rule)!, /unfinished download/);
  assert.equal(unfinishedSign('/lib/.9ca74c371a8202fd516e796fa5d4b1a4eec7355b.parts', 0, rule), null, 'kept for finished downloads too');
});

test('a typo in PLEX_RENAME_MIN_AGE_DAYS does not switch the guard off', () => {
  for (const bad of [undefined, '', ' ', 'seven', '7d', '-1', 'Infinity']) assert.equal(parseMinAgeDays(bad), 7, String(bad));
  assert.equal(parseMinAgeDays('14'), 14);
});

test('the release folder is the top one below the library, never the library itself or a tagged folder', () => {
  assert.equal(releaseFolder('/s/TV/Show S01-S04/Season 2/e.mkv', '/s/TV'), '/s/TV/Show S01-S04');
  assert.equal(releaseFolder('/s/Movies/Loose.mkv', '/s/Movies/'), null);
  assert.equal(releaseFolder('/s/TV/Show (2005) {tvdb-1}/Season 02/e.mkv', '/s/TV'), null);
  assert.equal(releaseFolder('/elsewhere/a/b.mkv', '/s/TV'), null);
});

test('one unfinished episode anywhere in the release holds all of it; Finder files do not', async () => {
  const files = { '/r/S1/e1.mkv': 'x', '/r/S2/e1.mkv': 'x', '/r/.DS_Store': 'x' };
  assert.equal(await unfinishedInFolder(makeMemFs(files, { mtimes: { '/r/.DS_Store': 99 * DAY } }), '/r', rule), null);
  assert.match((await unfinishedInFolder(makeMemFs(files, { mtimes: { '/r/S2/e1.mkv': 99 * DAY } }), '/r', rule))!, /another file/);
});

test('a folder is read again once the remembered answer is old', async () => {
  const mtimes: Record<string, number> = {};
  const check = folderChecker(makeMemFs({ '/r/a.mkv': 'x' }, { mtimes }), 1000);
  assert.equal(await check('/r', rule), null);
  mtimes['/r/a.mkv'] = rule.now;
  assert.equal(await check('/r', rule), null);
  assert.ok(await check('/r', { ...rule, now: rule.now + 1000 }));
});

test('holes are found in a real file, and a complete or small one passes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'holes-'));
  const full = join(dir, 'full.mkv');
  writeFileSync(full, Buffer.alloc(8 * 1024 * 1024, 7));
  assert.equal(await holesIn(realReadFs, full), null);
  const small = join(dir, 'small.mkv');
  writeFileSync(small, 'abc');
  assert.equal(await holesIn(realReadFs, small), null);
  // As a download app makes it: the first part written, the rest still empty, the size already final.
  const holed = join(dir, 'holed.mkv');
  writeFileSync(holed, Buffer.alloc(6 * 1024 * 1024, 7));
  truncateSync(holed, 8 * 1024 * 1024);
  assert.match((await holesIn(realReadFs, holed))!, /parts missing/);
});
