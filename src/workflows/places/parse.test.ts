// parse.test.ts: lists with square brackets in the name are AI-generated and are
// left out of the workflow, by both readers of the raw CSVs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { collectResolvableCids, isExcludedList, listExcludedCsvFiles, listSavedCsvFiles } from './parse.js';

function csv(...cidHexes: string[]): string {
  return 'Title,Note,URL,Tags,Comment\n' + cidHexes
    .map((c) => `Place ${c},,https://www.google.com/maps/place/P/data=!4m2!3m1!1s0x1:0x${c},,\n`)
    .join('');
}

test('isExcludedList matches square brackets with something inside, anywhere in the name', () => {
  assert.equal(isExcludedList('[Nomadtable] Tokyo Social Starters.csv'), true);
  assert.equal(isExcludedList('Tokyo [AI] picks'), true);
  assert.equal(isExcludedList('Tokyo picks [AI].csv'), true);
  assert.equal(isExcludedList('Want to Go - Japan.csv'), false);
  assert.equal(isExcludedList('Default list(1).csv'), false);
  assert.equal(isExcludedList('Odd [ name.csv'), false);
  assert.equal(isExcludedList('Empty [] name.csv'), false);
});

test('bracketed lists are left out, but a place also in an ordinary list is kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'places-parse-'));
  writeFileSync(join(dir, 'Food.csv'), csv('a', 'b'));
  writeFileSync(join(dir, '[Nomadtable] Tokyo.csv'), csv('b', 'c'));

  assert.deepEqual(listSavedCsvFiles(dir), ['Food.csv']);
  assert.deepEqual(listExcludedCsvFiles(dir), ['[Nomadtable] Tokyo.csv']);
  assert.deepEqual(collectResolvableCids(dir), ['10', '11']);
});
