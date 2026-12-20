import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendOriginalName, originalPathResolver, readOriginalNames } from './original-names.js';

const dir = '/volume1/TV/The Office/Season 06';
const at = '2026-12-19T19:28:00.000Z';

test('a file is followed back through every move to its first name', () => {
  const original = originalPathResolver([
    { from: `${dir}/rel/S06E06 - Mafia.mkv`, to: `${dir}/s06e06 - The Lover.mkv`, bytes: 708 },
    { from: `${dir}/s06e06 - The Lover.mkv`, to: `${dir}/s06e05 - Mafia.mkv`, bytes: 708 },
  ]);
  assert.equal(original(`${dir}/s06e05 - Mafia.mkv`, 708), `${dir}/rel/S06E06 - Mafia.mkv`);
  assert.equal(original(`${dir}/never moved.mkv`, 1), `${dir}/never moved.mkv`);
});

test('two files that had the same name at different times are told apart by size', () => {
  const original = originalPathResolver([
    { from: `${dir}/S06E06 - Mafia.mkv`, to: `${dir}/s06e06 - The Lover.mkv`, bytes: 708 },
    { from: `${dir}/S06E07 - The Lover.mkv`, to: `${dir}/s06e07 - Koi Pond.mkv`, bytes: 707 },
    { from: `${dir}/s06e07 - Koi Pond.mkv`, to: `${dir}/s06e06 - The Lover.mkv`, bytes: 707 },
  ]);
  assert.equal(original(`${dir}/s06e06 - The Lover.mkv`, 707), `${dir}/S06E07 - The Lover.mkv`);
  assert.equal(original(`${dir}/s06e06 - The Lover.mkv`, undefined), `${dir}/s06e06 - The Lover.mkv`, 'no size, no guess');
});

test('a loop of renames ends, and the case and accent form of a path do not matter', () => {
  const loop = originalPathResolver([{ from: '/a', to: '/b', bytes: 1 }, { from: '/b', to: '/a', bytes: 1 }]);
  assert.ok(['/a', '/b'].includes(loop('/a', 1)));
  const accents = originalPathResolver([{ from: '/TV/old.mkv', to: '/TV/Doppelga\u0308ngers.mkv', bytes: 5 }]);
  assert.equal(accents('/tv/Doppelg\u00e4ngers.mkv', 5), '/TV/old.mkv');
});

test('a rename that only changed capitals does not hide the arrival name', () => {
  const arrival = { from: `${dir}/S01E05 - Tests and Breasts.mkv`, to: `${dir}/s01e05 - I'm With the Band.mkv`, bytes: 17 };
  const capitals = { from: arrival.to, to: `${dir}/s01e05 - I'm with the Band.mkv`, bytes: 17 };
  for (const records of [[arrival, capitals], [capitals, arrival]]) {
    assert.equal(originalPathResolver(records)(capitals.to, 17), arrival.from, 'in whatever order the records come');
  }
});

test('the permanent record survives a torn line and a missing file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'orig-')), 'data', 'original-names.ndjson');
  assert.deepEqual(readOriginalNames(file), []);
  appendOriginalName(file, { at, from: '/a', to: '/b', bytes: 2 });
  appendFileSync(file, '{"from":"/torn');
  assert.deepEqual(readOriginalNames(file).map((r) => r.to), ['/b']);
  writeFileSync(file, 'not json\n{"from":1,"to":"/x","bytes":2}\n');
  assert.deepEqual(readOriginalNames(file), []);
});
