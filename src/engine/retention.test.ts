// withLockRetry: a chunk that finds the database locked is tried again; anything
// else, or a lock that never clears, is thrown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withLockRetry } from './retention.js';

const locked = () => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

test('a locked chunk is retried until it goes through', async () => {
  let calls = 0;
  const result = await withLockRetry(() => {
    calls++;
    if (calls < 3) throw locked();
    return 'done';
  }, { waitMs: 1 });
  assert.equal(result, 'done');
  assert.equal(calls, 3);
});

test('a lock that outlasts every retry is thrown', async () => {
  let calls = 0;
  await assert.rejects(() => withLockRetry(() => { calls++; throw locked(); }, { retries: 2, waitMs: 1 }), /database is locked/);
  assert.equal(calls, 3, 'the first try plus two retries');
});

test('any other error is thrown at once', async () => {
  let calls = 0;
  await assert.rejects(() => withLockRetry(() => { calls++; throw new Error('no such table'); }, { waitMs: 1 }), /no such table/);
  assert.equal(calls, 1);
});
