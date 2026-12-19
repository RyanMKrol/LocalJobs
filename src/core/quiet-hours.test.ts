// Quiet hours: a workflow that declares a long expected run must be scheduled to
// start and finish inside them; anything short, or manual only, is unrestricted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LONG_RUN_MINUTES, parseQuietHours, scheduleProblem } from './quiet-hours.js';

const night = parseQuietHours('02:00-07:00')!;
const from = new Date(2026, 11, 20, 12, 0, 0); // a fixed local noon, so the fires are deterministic

test('parseQuietHours reads HH:MM-HH:MM and refuses anything else', () => {
  assert.deepEqual(parseQuietHours('02:00-07:00'), { startMin: 120, endMin: 420, label: '02:00-07:00' });
  assert.deepEqual(parseQuietHours(' 23:30 - 6:00 '), { startMin: 1410, endMin: 360, label: '23:30-06:00' });
  for (const bad of ['', 'night', '2-7', '25:00-07:00', '02:00-07:60', '03:00-03:00']) {
    assert.equal(parseQuietHours(bad), null, `"${bad}" is not a window`);
  }
});

test('a short or manual-only workflow may run at any time', () => {
  assert.equal(scheduleProblem({ name: 'quick' }, '0 14 * * *', night, from), null);
  assert.equal(scheduleProblem({ name: 'quick', expectedMinutes: LONG_RUN_MINUTES - 1 }, '0 14 * * *', night, from), null);
  assert.equal(scheduleProblem({ name: 'manual', expectedMinutes: 120 }, null, night, from), null);
});

test('a long workflow must start and finish inside the quiet hours', () => {
  const long = { name: 'long', expectedMinutes: 125 };
  assert.equal(scheduleProblem(long, '0 2 * * *', night, from), null, '02:00 + 125 min ends 04:05');
  assert.equal(scheduleProblem(long, '55 4 * * *', night, from), null, '04:55 + 125 min ends exactly 07:00');
  assert.match(scheduleProblem(long, '0 1 * * *', night, from)!, /start at 01:00.*outside the quiet hours \(02:00-07:00\)/);
  assert.match(scheduleProblem(long, '0 5 * * *', night, from)!, /running until about 07:05/);
  assert.match(scheduleProblem(long, '0 14 * * *', night, from)!, /start at 14:00/);
});

test('every fire of the schedule is checked, not just the next one', () => {
  // Fine at 02:00, not at 15:00.
  assert.match(scheduleProblem({ name: 'long', expectedMinutes: 30 }, '0 2,15 * * *', night, from)!, /start at 15:00/);
});

test('a window that crosses midnight works', () => {
  const late = parseQuietHours('23:00-06:00')!;
  const long = { name: 'long', expectedMinutes: 120 };
  assert.equal(scheduleProblem(long, '30 23 * * *', late, from), null, '23:30 + 2h ends 01:30');
  assert.equal(scheduleProblem(long, '0 4 * * *', late, from), null, '04:00 + 2h ends exactly 06:00');
  assert.match(scheduleProblem(long, '0 5 * * *', late, from)!, /running until about 07:00/);
  assert.match(scheduleProblem(long, '0 22 * * *', late, from)!, /start at 22:00/);
});

test('a run longer than the whole window can never fit', () => {
  assert.match(scheduleProblem({ name: 'huge', expectedMinutes: 400 }, '0 2 * * *', night, from)!, /longer than the quiet hours/);
});
