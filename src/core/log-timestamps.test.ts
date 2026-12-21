import assert from 'node:assert/strict';
import { test } from 'node:test';
import { format } from 'node:util';
import { withTimestamp } from './log-timestamps.js';

test('each message gets the time in front and is otherwise printed as console would', () => {
  const lines: string[] = [];
  const log = withTimestamp((...args) => { lines.push(format(...args)); }, () => new Date('2026-12-21T10:20:00Z'));
  log('[daemon] up');
  log('%d of %s', 2, 'three', { a: 1 });
  log('100% done %s');
  assert.deepEqual(lines, [
    '2026-12-21T10:20:00.000Z [daemon] up',
    '2026-12-21T10:20:00.000Z 2 of three { a: 1 }',
    '2026-12-21T10:20:00.000Z 100% done %s',
  ]);
});

test('an error keeps its stack', () => {
  let line = '';
  withTimestamp((...args) => { line = format(...args); })('failed:', new Error('boom'));
  assert.match(line, /^\d{4}-\d\d-\d\dT\S+Z failed: Error: boom\n\s+at /);
});
