// Behavioural tests for the guard scan: NO live Plex, NO real pushes. An
// injected plexFetch serves synthetic section listings and the test context
// captures what is announced. The data dir + DB are auto-redirected to scratch under test
// (resolveWorkflowDataDir / the test DB guard). The tests assert the core
// write-ordering invariant: the baseline snapshot is only overwritten after
// the alert path settles.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { existsSync, rmSync } from 'node:fs';
import type { Announcement, AnnouncingContext } from '../../../engine/index.js';
import { announcingContext } from '../../../engine/testing/announce.js';
import { registerService } from '../../../core/services.js';
import { isWorkItemDone, markWorkItem } from '../../../db/store.js';
import { plexLibraryGuardConfig } from '../config.js';
import { readSnapshot } from '../lib.js';
import type { GuardEpisodeMeta, GuardMovieMeta, GuardReportFile } from '../types.js';
import { runScan, ALERT_JOB } from './scan.js';
import { readJsonFile } from '../../../engine/fsjson.js';

const GB = 1024 ** 3;

function fakeCtx(announced: Announcement[] = []): AnnouncingContext {
  return announcingContext(announced);
}

function movie(n: number, sizeGb = 1): GuardMovieMeta {
  return { title: `Movie ${n}`, year: 2020, ratingKey: `m${n}`, Media: [{ Part: [{ id: 100 + n, file: `/movies/m${n}.mkv`, size: sizeGb * GB }] }] };
}
function episode(n: number, sizeGb = 1): GuardEpisodeMeta {
  return { title: `Ep ${n}`, grandparentTitle: 'Show', parentIndex: 1, index: n, ratingKey: `e${n}`, Media: [{ Part: [{ id: 200 + n, file: `/tv/e${n}.mkv`, size: sizeGb * GB }] }] };
}

/** plexFetch serving the given fixtures, counting invocations per path. */
function fakePlex(movies: GuardMovieMeta[], episodes: GuardEpisodeMeta[]) {
  const callsByPath = new Map<string, number>();
  const fetch = async <T,>(path: string): Promise<T> => {
    callsByPath.set(path, (callsByPath.get(path) ?? 0) + 1);
    const items = path.includes('type=4') ? episodes : movies;
    return { MediaContainer: { Metadata: items } } as T;
  };
  return { fetch, callsByPath };
}

registerService({ name: 'plex', category: 'api' });

describe('runScan (plex-library-guard)', () => {
  beforeEach(() => {
    rmSync(plexLibraryGuardConfig.snapshotOut, { force: true });
    rmSync(plexLibraryGuardConfig.reportOut, { force: true });
  });

  it('first run seeds the baseline, sends no push, records the day ledger row', async () => {
    const { fetch } = fakePlex([movie(1), movie(2)], [episode(1)]);
    const calls: Announcement[] = [];
    const now = new Date('2026-08-01T10:30:00Z');

    await runScan(fakeCtx(calls), { now, plexFetch: fetch });

    assert.equal(calls.length, 0, 'seeding run never alerts');
    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.ok(snap, 'baseline written');
    assert.equal(snap.fileCount, 3);
    const report = readJsonFile<GuardReportFile | null>(plexLibraryGuardConfig.reportOut, null);
    assert.ok(report);
    assert.equal(report.firstRun, true);
    assert.equal(report.alerted, false);
  });

  it('an unchanged library sends no push and advances the baseline', async () => {
    const { fetch } = fakePlex([movie(1)], [episode(1)]);
    const calls: Announcement[] = [];

    await runScan(fakeCtx(calls), { now: new Date('2026-08-02T10:30:00Z'), plexFetch: fetch });
    await runScan(fakeCtx(calls), { now: new Date('2026-08-03T10:30:00Z'), plexFetch: fetch });

    assert.equal(calls.length, 0);
    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.equal(snap?.generatedAt, '2026-08-03T10:30:00.000Z', 'baseline advanced to the second run');
  });

  it('a deleted file sends ONE urgent push naming it, marks the alert ledger, and overwrites the baseline', async () => {
    const before = fakePlex([movie(1), movie(2)], [episode(1)]);
    const calls: Announcement[] = [];
    const seedNow = new Date('2026-08-04T10:30:00Z');
    await runScan(fakeCtx(calls), { now: seedNow, plexFetch: before.fetch });

    const after = fakePlex([movie(1)], [episode(1)]); // movie 2 deleted
    await runScan(fakeCtx(calls), { now: new Date('2026-08-05T10:30:00Z'), plexFetch: after.fetch });

    assert.equal(calls.length, 1, 'exactly one combined alert');
    assert.match(calls[0].title, /1 file\(s\) missing/);
    assert.ok(calls[0].body.includes('Movie 2 (2020)'), 'push names the missing title');
    assert.equal(calls[0].priority, 'urgent');
    assert.equal(isWorkItemDone(ALERT_JOB, seedNow.toISOString(), 1), true, 'alert ledger keyed by the previous baseline');
    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.equal(snap?.fileCount, 2, 'baseline overwritten after the successful alert');
  });

  it('an old copy that goes after a move between volumes sends no push, and is logged', async () => {
    const copy = (id: number, volume: string) => ({ Part: [{ id, file: `/${volume}/Movies/m1.mkv`, size: 80 * GB }] });
    const calls: Announcement[] = [];
    const both = fakePlex([{ ...movie(1), Media: [copy(1, 'volume2'), copy(2, 'volume1')] }], [episode(1)]);
    await runScan(fakeCtx(calls), { now: new Date('2026-08-04T11:30:00Z'), plexFetch: both.fetch });

    const logs: string[] = [];
    const ctx: AnnouncingContext = { ...fakeCtx(calls), log: (message) => void logs.push(message) };
    const moved = fakePlex([{ ...movie(1), Media: [copy(2, 'volume1')] }], [episode(1)]);
    await runScan(ctx, { now: new Date('2026-08-05T11:30:00Z'), plexFetch: moved.fetch });

    assert.equal(calls.length, 0, 'the film is still in the library');
    assert.ok(logs.some((l) => l.includes('REMOVED COPY: Movie 1 (2020)')), 'the run log names the removed copy');
    assert.equal(readSnapshot(plexLibraryGuardConfig.snapshotOut)?.fileCount, 2, 'baseline advanced');
  });

  it('an alert that cannot be saved throws AND leaves the baseline untouched, so the retry re-alerts', async () => {
    const before = fakePlex([movie(1), movie(2)], [episode(1)]);
    const seedNow = new Date('2026-08-06T10:30:00Z');
    await runScan(fakeCtx(), { now: seedNow, plexFetch: before.fetch });

    const after = fakePlex([movie(1)], [episode(1)]);
    await assert.rejects(
      () => runScan(announcingContext([], { fails: true }), { now: new Date('2026-08-07T10:30:00Z'), plexFetch: after.fetch }),
      /could not save the announcement/,
    );

    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.equal(snap?.generatedAt, seedNow.toISOString(), 'baseline NOT overwritten');
    assert.equal(isWorkItemDone(ALERT_JOB, seedNow.toISOString(), 1), false, 'alert not marked sent');
  });

  it('an already-alerted baseline is not re-pushed, but the baseline still advances', async () => {
    const before = fakePlex([movie(1), movie(2)], [episode(1)]);
    const calls: Announcement[] = [];
    const seedNow = new Date('2026-08-08T10:30:00Z');
    await runScan(fakeCtx(calls), { now: seedNow, plexFetch: before.fetch });
    markWorkItem(ALERT_JOB, seedNow.toISOString(), 'success', { detail: { name: 'pre-marked (simulates a crash after push)' } });

    const after = fakePlex([movie(1)], [episode(1)]);
    const runNow = new Date('2026-08-09T10:30:00Z');
    await runScan(fakeCtx(calls), { now: runNow, plexFetch: after.fetch });

    assert.equal(calls.length, 0, 'no duplicate push for the same baseline');
    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.equal(snap?.generatedAt, runNow.toISOString(), 'baseline still advances');
  });

  it('an empty movie read throws before writing anything', async () => {
    const { fetch } = fakePlex([], [episode(1)]);
    const calls: Announcement[] = [];

    await assert.rejects(() => runScan(fakeCtx(calls), { now: new Date('2026-08-10T10:30:00Z'), plexFetch: fetch }), /Empty Plex read/);

    assert.equal(calls.length, 0);
    assert.equal(existsSync(plexLibraryGuardConfig.snapshotOut), false, 'no snapshot written');
    assert.equal(existsSync(plexLibraryGuardConfig.reportOut), false, 'no report written');
  });

  it('a suspected partial read (>50% missing) still alerts but preserves the baseline and fails the run', async () => {
    const movies = Array.from({ length: 11 }, (_, i) => movie(i + 1));
    const before = fakePlex(movies, [episode(1)]); // 12 files
    const calls: Announcement[] = [];
    const seedNow = new Date('2026-08-11T10:30:00Z');
    await runScan(fakeCtx(calls), { now: seedNow, plexFetch: before.fetch });

    const after = fakePlex([movie(1), movie(2)], [episode(1)]); // 9/12 missing = 75%
    await assert.rejects(
      () => runScan(fakeCtx(calls), { now: new Date('2026-08-12T10:30:00Z'), plexFetch: after.fetch }),
      /Suspected partial Plex read/,
    );

    assert.equal(calls.length, 1, 'the alert still fires: mass deletion is the disaster case');
    const snap = readSnapshot(plexLibraryGuardConfig.snapshotOut);
    assert.equal(snap?.generatedAt, seedNow.toISOString(), 'baseline preserved for the next run to re-diff');
    const report = readJsonFile<GuardReportFile | null>(plexLibraryGuardConfig.reportOut, null);
    assert.equal(report?.suspectPartialRead, true);
  });

  it('reads are LIVE: two runs both hit Plex (cache opt-out, inverse of the space-saver cache test)', async () => {
    const { fetch, callsByPath } = fakePlex([movie(1)], [episode(1)]);

    await runScan(fakeCtx(), { now: new Date('2026-08-13T09:00:00Z'), plexFetch: fetch });
    await runScan(fakeCtx(), { now: new Date('2026-08-13T10:00:00Z'), plexFetch: fetch });

    assert.equal(callsByPath.size, 2, 'two distinct Plex paths (movies + episodes)');
    for (const [path, count] of callsByPath) {
      assert.equal(count, 2, `path "${path}" is fetched on BOTH runs — the guard never reads the response cache`);
    }
  });
});
