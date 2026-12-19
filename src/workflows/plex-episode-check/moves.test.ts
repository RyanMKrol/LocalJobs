// moves.ts tests: ordering, rollback, crash position and undo, on the in-memory file system.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeMemFs } from '../plex-rename/memfs.js';
import { orderMoves, readRecords, recordPath, reversed, runMoves, saveRecord, stepsMade, TEMP_SUFFIX, undoRecord, type CorrectionRecord, type FileMove } from './moves.js';

const D = '/tv/S';
const mv = (from: string, to: string, bytes: number): FileMove => ({ from: `${D}/${from}`, to: `${D}/${to}`, bytes });
const quiet = () => {};
/** a, bb, ccc…: content whose length tells the files apart. */
const disk = (names: Record<string, number>) => makeMemFs(Object.fromEntries(Object.entries(names).map(([n, size]) => [`${D}/${n}`, String(size).repeat(size).slice(0, size)])), { caseInsensitive: true });
const shape = (fs: ReturnType<typeof disk>) => Object.fromEntries([...fs.files].map(([p, c]) => [p.slice(D.length + 1), c.length]));

// e6 is wrongly called what e7 should be, and so on down the season.
const CHAIN = [mv('e7 Lover', 'e6 Mafia', 1), mv('e8 Pond', 'e7 Lover', 2), mv('e9 X', 'e8 Pond', 3)];
const SWAP = [mv('e1 A', 'e2 B', 1), mv('e2 B', 'e1 A', 2)];

test('a name is only given out once the file that has it has moved on', async () => {
  const fs = disk({ 'e7 Lover': 1, 'e8 Pond': 2, 'e9 X': 3 });
  const steps = orderMoves([...CHAIN].reverse(), new Set(fs.files.keys()));
  assert.deepEqual(steps.map((s) => s.bytes), [1, 2, 3]);
  await runMoves(fs, steps, quiet);
  assert.deepEqual(shape(fs), { 'e6 Mafia': 1, 'e7 Lover': 2, 'e8 Pond': 3 });
});

test('a swap goes through one temporary name that Plex cannot read', async () => {
  const fs = disk({ 'e1 A': 1, 'e2 B': 2 });
  const steps = orderMoves(SWAP, new Set(fs.files.keys()));
  assert.equal(steps.filter((s) => s.to.endsWith(TEMP_SUFFIX)).length, 1);
  await runMoves(fs, steps, quiet);
  assert.deepEqual(shape(fs), { 'e2 B': 1, 'e1 A': 2 });
});

test('a change of capitals only is made, through a temporary name', async () => {
  const fs = disk({ 'e1 the a': 1 });
  await runMoves(fs, orderMoves([mv('e1 the a', 'e1 The A', 1)], new Set(fs.files.keys())), quiet);
  assert.deepEqual(shape(fs), { 'e1 The A': 1 });
});

test('a name held by a file that is staying, or wanted twice, is refused before anything moves', () => {
  assert.throws(() => orderMoves([mv('a', 'b', 1)], new Set([`${D}/a`, `${D}/B`])), /staying/);
  assert.throws(() => orderMoves([mv('a', 'c', 1), mv('b', 'C', 2)], new Set()), /two files/);
});

test('when one rename fails, the ones before it are put back', async () => {
  const fs = disk({ 'e7 Lover': 1, 'e8 Pond': 2, 'e9 X': 3 });
  const before = shape(fs);
  const rename = fs.rename.bind(fs);
  fs.rename = async (from, to) => {
    if (from.endsWith('e9 X')) throw new Error('EIO');
    return rename(from, to);
  };
  await assert.rejects(runMoves(fs, orderMoves(CHAIN, new Set(fs.files.keys())), quiet), /EIO.*2 rename\(s\) made before it were undone/);
  assert.deepEqual(shape(fs), before);
});

test('after a crash, the files themselves say how far it got', async () => {
  for (const [moves, names] of [[CHAIN, { 'e7 Lover': 1, 'e8 Pond': 2, 'e9 X': 3 }], [SWAP, { 'e1 A': 1, 'e2 B': 2 }]] as const) {
    const fs = disk(names);
    const steps = orderMoves([...moves], new Set(fs.files.keys()));
    for (let k = 0; k <= steps.length; k++) {
      assert.equal(await stepsMade(fs, steps), k);
      if (k < steps.length) await fs.rename(steps[k].from, steps[k].to);
    }
  }
  const fs = disk({ 'e7 Lover': 9, 'e8 Pond': 2, 'e9 X': 3 });
  assert.equal(await stepsMade(fs, orderMoves(CHAIN, new Set())), null, 'a file of another size is not ours');
});

test('two files of exactly the same size: the record decides, and without one nothing is assumed', async () => {
  const twins = [mv('e1 A', 'e2 B', 5), mv('e2 B', 'e1 A', 5)];
  const fs = disk({ 'e1 A': 5, 'e2 B': 5 });
  const steps = orderMoves(twins, new Set(fs.files.keys()));
  assert.equal(await stepsMade(fs, steps), null);
  assert.equal(await stepsMade(fs, steps, steps.length), steps.length);
});

test('undo puts everything back and refuses when a file is not where it should be', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'episode-check-'));
  const fs = disk({ 'e7 Lover': 1, 'e8 Pond': 2, 'e9 X': 3 });
  const before = shape(fs);
  const steps = orderMoves(CHAIN, new Set(fs.files.keys()));
  const record: CorrectionRecord = { season: 'The Office (US) season 6', seasonKey: 'k', at: 'x', status: 'done', files: CHAIN, steps };
  const path = recordPath(dir, record.season, new Date('2026-12-20T06:30:00Z'));
  saveRecord(path, record);
  assert.match(path, /2026-12-20T06-30-00-000Z-The-Office-US-season-6\.json$/);
  await runMoves(fs, steps, quiet);

  const moved = `${D}/e8 Pond`;
  const content = fs.files.get(moved)!;
  fs.files.delete(moved);
  await assert.rejects(undoRecord(fs, path, record, quiet), /Nothing was changed/);
  fs.files.set(moved, content);

  assert.equal(await undoRecord(fs, path, record, quiet), 3);
  assert.deepEqual(shape(fs), before);
  assert.equal(readRecords(dir)[0].record.status, 'undone');
  assert.deepEqual(reversed(reversed(steps)), steps);
});
