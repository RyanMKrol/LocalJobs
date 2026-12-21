// plex-poster-backup: the helpers and all four stages, with a fake Plex and a
// temp folder standing in for the archive. No network, no real archive.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Announcement, JobContext } from '../../engine/index.js';
import { announcingContext } from '../../engine/testing/announce.js';
import { getWorkItem } from '../../db/store.js';
import { plexPostersConfig } from './config.js';
import { backupReport, posterList, posterSet } from './contracts.js';
import { archiveStep, ARCHIVE_MARKER, assertArchiveReady, classifyChange, diffSnapshots, failureTolerance, identityKey, label, listArchiveImages, sha1, snapshotFileName, storeImage } from './lib.js';
import { ALERT_JOB, runAlert } from './stages/alert.js';
import { runFetch } from './stages/fetch.js';
import { runList, type PlexGetter } from './stages/list.js';
import { runRecord } from './stages/record.js';
import type { BackupReport, ChangeReason, PosterChange, PosterItem, PosterItemWithImage, PosterList, SnapshotManifest } from './types.js';

const tmp = mkdtempSync(join(tmpdir(), 'lj-posters-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function ctx(): JobContext & { logs: string[] } {
  const logs: string[] = [];
  return { logs, log: (m) => { logs.push(m); }, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
}

/** A fresh, marked archive folder. */
function archive(name: string): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ARCHIVE_MARKER), 'archive\n');
  return dir;
}

const movie = (key: string, title: string, version = 1): PosterItem => ({
  type: 'movie', ratingKey: key, guid: `plex://movie/${key}`, sectionId: '4', sectionTitle: 'Films', title, year: '1999',
  thumb: `/library/metadata/${key}/thumb/${version}`,
});
const season = (key: string, n: number, showGuid = 'plex://show/s1'): PosterItem => ({
  type: 'season', ratingKey: key, guid: `plex://season/${key}`, sectionId: '5', sectionTitle: 'TV', title: `Season ${n}`, year: null,
  thumb: `/library/metadata/${key}/thumb/1`, index: n, show: { ratingKey: '900', guid: showGuid, title: 'Severance', year: '2022' },
});
const listOf = (items: PosterItem[]): PosterList => ({ generatedAt: '2026-11-08T04:00:00.000Z', server: { machineIdentifier: 'MID' }, sections: [{ id: '4', title: 'Films', type: 'movie' }], items });
/** A downloader that serves `bytes[thumb]` and counts calls. */
function downloader(bytes: Record<string, string>) {
  const calls: string[] = [];
  return {
    calls,
    download: async (thumb: string) => {
      calls.push(thumb);
      if (!(thumb in bytes)) throw new Error(`Plex HTTP 404 for ${thumb}`);
      return { buffer: Buffer.from(bytes[thumb]), contentType: 'image/jpeg' };
    },
  };
}

// ── helpers ──

test('label and identityKey: a season is named and matched through its show', () => {
  assert.equal(label(movie('1', 'Heat')), 'Heat (1999)');
  assert.equal(label(season('2', 2)), 'Severance (2022) / Season 2');
  // The same title under a new ratingKey (Plex re-created it) is still the same title.
  assert.equal(identityKey(movie('1', 'Heat')), identityKey({ ...movie('1', 'Heat'), ratingKey: '777' }));
  assert.equal(identityKey(season('2', 2)), identityKey({ ...season('99', 2), guid: 'plex://season/other' }));
  // An unmatched item has only its ratingKey to go on.
  assert.equal(identityKey({ ...movie('5', 'Home video'), guid: 'local://5' }), 'lib:4|movie|key:5');
  // The same title in a second library is a different thing to back up.
  assert.notEqual(identityKey(movie('1', 'Heat')), identityKey({ ...movie('1', 'Heat'), sectionId: '6', sectionTitle: 'Other films' }));
});

test('diffSnapshots: a title held in two libraries, with a different poster in each, is not a change', () => {
  const img = (s: string) => ({ sha1: s, file: `images/${s}.jpg`, bytes: 1, contentType: 'image/jpeg' });
  const inTv = { ...season('10', 1), image: img('tv-poster') };
  const inOther = { ...season('20', 1), sectionId: '6', sectionTitle: 'Downloadable', image: img('other-poster') };
  // Same snapshot twice, in either order: nothing changed.
  for (const now of [[inTv, inOther], [inOther, inTv]]) {
    const d = diffSnapshots([inTv, inOther], now);
    assert.deepEqual([d.compared, d.changed.length, d.added.length, d.removed.length], [2, 0, 0, 0]);
  }
  // And a real change in one library is seen, and named once.
  const d = diffSnapshots([inTv, inOther], [inTv, { ...inOther, image: img('new-poster') }]);
  assert.deepEqual(d.changed.map((c) => `${c.now.ratingKey}:${c.before.image?.sha1}->${c.now.image?.sha1}`), ['20:other-poster->new-poster']);
});

test('assertArchiveReady: refuses a folder with no marker and never creates the root', () => {
  assert.throws(() => assertArchiveReady(''), /PLEX_POSTER_ARCHIVE_DIR is not set/);
  // An empty folder is what a stale mount point looks like.
  const stale = join(tmp, 'stale-mountpoint');
  mkdirSync(stale);
  assert.throws(() => assertArchiveReady(stale), /was not found.*probably not mounted\. Nothing was written/);
  assert.deepEqual(readdirSync(stale), [], 'nothing was created inside it');
  const missing = join(tmp, 'does-not-exist');
  assert.throws(() => assertArchiveReady(missing), /was not found/);
  assert.equal(existsSync(missing), false, 'the root was not created');
  const ok = archive('ready');
  assertArchiveReady(ok);
  assert.ok(existsSync(join(ok, 'images')) && existsSync(join(ok, 'snapshots')));
});

test('storeImage: named by SHA-1, stored once, never left half-written under its real name', () => {
  const dir = archive('store');
  assertArchiveReady(dir);
  const a = storeImage(dir, Buffer.from('poster-a'), 'image/jpeg');
  assert.equal(a.sha1, sha1(Buffer.from('poster-a')));
  assert.equal(a.file, `images/${a.sha1}.jpg`);
  assert.equal(readFileSync(join(dir, a.file), 'utf8'), 'poster-a');
  const again = storeImage(dir, Buffer.from('poster-a'), 'image/jpeg');
  assert.deepEqual(again, a);
  assert.equal(storeImage(dir, Buffer.from('p'), 'image/png').file.endsWith('.png'), true);
  assert.deepEqual([...listArchiveImages(dir)].sort(), [a.file, `images/${sha1(Buffer.from('p'))}.png`].sort());
  assert.equal(readdirSync(join(dir, 'images')).some((f) => f.endsWith('.part')), false);
});

test('diffSnapshots: compares the bytes, not the path, and follows a title across a new ratingKey', () => {
  const img = (s: string) => ({ sha1: s, file: `images/${s}.jpg`, bytes: 1, contentType: 'image/jpeg' });
  const before: PosterItemWithImage[] = [
    { ...movie('1', 'Heat'), image: img('aaa') },
    { ...movie('2', 'Ronin'), image: img('bbb') },
    { ...movie('3', 'Gone'), image: img('ccc') },
    { ...season('10', 1), image: img('ddd') },
  ];
  const now: PosterItemWithImage[] = [
    { ...movie('1', 'Heat', 9), image: img('aaa') },             // path changed, same bytes: not a change
    { ...movie('2', 'Ronin'), ratingKey: '222', image: img('zzz') }, // re-created by Plex AND a new poster
    { ...season('10', 1), image: null },                          // lost its poster
    { ...movie('4', 'New'), image: img('eee') },
  ];
  const d = diffSnapshots(before, now);
  assert.equal(d.compared, 3);
  assert.deepEqual(d.changed.map((c) => `${label(c.now)}:${c.before.image?.sha1 ?? null}->${c.now.image?.sha1 ?? null}`), ['Ronin (1999):bbb->zzz', 'Severance (2022) / Season 1:ddd->null']);
  assert.deepEqual(d.added, ['New (1999)']);
  assert.deepEqual(d.removed, ['Gone (1999)']);
});

test('failureTolerance and snapshotFileName', () => {
  assert.equal(failureTolerance(100), 10);
  assert.equal(failureTolerance(4500), 90);
  assert.equal(snapshotFileName('2026-11-05T00:37:19.157Z'), 'posters-2026-11-05T00-37-19-157Z.json');
});

// ── stage 1: list ──

test('list: every film and TV library, discovered from Plex; other kinds skipped; an empty read fails', async () => {
  const asked: string[] = [];
  const get: PlexGetter = async <T>(path: string): Promise<T> => {
    asked.push(path);
    const reply = (v: unknown) => v as T;
    if (path === '/identity') return reply({ MediaContainer: { machineIdentifier: 'MID' } });
    // Item 2 is not answered for; 901 carries a lock on something other than its poster.
    if (path === '/library/metadata/1,2,900,901') return reply({ MediaContainer: { Metadata: [{ ratingKey: '1', Field: [{ name: 'thumb', locked: true }] }, { ratingKey: '900' }, { ratingKey: '901', Field: [{ name: 'title', locked: true }] }] } });
    if (path === '/library/sections') return reply({ MediaContainer: { Directory: [{ key: '4', title: 'Films', type: 'movie' }, { key: '5', title: 'TV', type: 'show' }, { key: '7', title: 'Music', type: 'artist' }] } });
    if (path.startsWith('/library/sections/4/all?type=1')) return reply({ MediaContainer: { Metadata: [{ ratingKey: '1', guid: 'plex://movie/1', title: 'Heat', year: 1995, thumb: '/library/metadata/1/thumb/5' }, { ratingKey: '2', title: 'No art' }] } });
    if (path.startsWith('/library/sections/5/all?type=2')) return reply({ MediaContainer: { Metadata: [{ ratingKey: '900', guid: 'plex://show/s1', title: 'Severance', year: 2022, thumb: '/library/metadata/900/thumb/1' }] } });
    if (path.startsWith('/library/sections/5/all?type=3')) return reply({ MediaContainer: { Metadata: [{ ratingKey: '901', guid: 'plex://season/901', title: 'Season 2', index: 2, thumb: '/library/metadata/901/thumb/1', parentRatingKey: '900', parentGuid: 'plex://show/s1', parentTitle: 'Severance', parentYear: 2022 }] } });
    throw new Error(`unexpected ${path}`);
  };
  const c = ctx();
  const list = await runList(c, { get });
  assert.equal(list.server.machineIdentifier, 'MID');
  assert.deepEqual(list.sections.map((s) => s.title), ['Films', 'TV']);
  assert.deepEqual(list.items.map((i) => `${i.type}:${label(i)}:${i.thumb ?? 'none'}`), [
    'movie:Heat (1995):/library/metadata/1/thumb/5',
    'movie:No art:none',
    'show:Severance (2022):/library/metadata/900/thumb/1',
    'season:Severance (2022) / Season 2:/library/metadata/901/thumb/1',
  ]);
  assert.deepEqual(list.items.map((i) => i.locked), [true, null, false, false], 'locked, unknown (never "not locked"), not locked, not locked');
  assert.equal(list.items[0].year, '1995', 'a numeric year is kept as text, as the manifest format has it');
  assert.equal(asked.some((p) => p.includes('/sections/7/')), false, 'the music library was not read');
  assert.ok(c.logs.some((l) => /skipping "Music"/.test(l)));
  assert.equal(posterList.check(list).ok, true);

  const empty: PlexGetter = async <T>(path: string): Promise<T> => (path === '/identity' ? { MediaContainer: { machineIdentifier: 'MID' } } : path === '/library/sections' ? { MediaContainer: { Directory: [{ key: '4', title: 'Films', type: 'movie' }] } } : { MediaContainer: {} }) as T;
  await assert.rejects(() => runList(ctx(), { get: empty }), /listed no films, shows or seasons/);
});

test('list: locks that cannot be read do not stop the backup', async () => {
  const get: PlexGetter = async <T>(path: string): Promise<T> => {
    if (path === '/identity') return { MediaContainer: { machineIdentifier: 'MID' } } as T;
    if (path === '/library/sections') return { MediaContainer: { Directory: [{ key: '4', title: 'Films', type: 'movie' }] } } as T;
    if (path.startsWith('/library/sections/4/all')) return { MediaContainer: { Metadata: [{ ratingKey: '1', guid: 'plex://movie/1', title: 'Heat', thumb: '/t/1' }] } } as T;
    throw new Error('Plex HTTP 500');
  };
  const c = ctx();
  const list = await runList(c, { get });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].locked, null);
  assert.ok(c.logs.some((l) => /could not read the locks of 1 title/.test(l)));
});

// ── stage 2: fetch ──

test('fetch: downloads what is new, reuses what is archived, and stores each image once', async () => {
  const dir = archive('fetch');
  const indexFile = join(tmp, 'fetch-index.json');
  const items = [movie('1', 'Heat'), movie('2', 'Ronin'), movie('3', 'Twin poster'), { ...movie('4', 'No art'), thumb: null }];
  const first = downloader({ '/library/metadata/1/thumb/1': 'AAA', '/library/metadata/2/thumb/1': 'BBB', '/library/metadata/3/thumb/1': 'AAA' });
  const set = await runFetch(ctx(), listOf(items), { archiveDir: dir, indexFile, download: first.download, concurrency: 2 });
  assert.deepEqual(set.counts, { items: 4, downloaded: 3, reused: 0, noPoster: 1, failed: 0 });
  assert.equal(set.items[0].image?.sha1, sha1(Buffer.from('AAA')));
  assert.equal(set.items[2].image?.sha1, set.items[0].image?.sha1, 'two titles with the same picture share one image');
  assert.equal(set.items[3].image, null);
  assert.equal(listArchiveImages(dir).size, 2, 'the shared picture is stored once');
  assert.equal(posterSet.check(set).ok, true);

  // A week later: one poster has a new path and new bytes, the rest are untouched.
  const second = downloader({ '/library/metadata/2/thumb/2': 'CCC' });
  const next = await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin', 2), movie('3', 'Twin poster'), { ...movie('4', 'No art'), thumb: null }]), { archiveDir: dir, indexFile, download: second.download });
  assert.deepEqual(second.calls, ['/library/metadata/2/thumb/2'], 'only the changed poster was downloaded');
  assert.deepEqual(next.counts, { items: 4, downloaded: 1, reused: 2, noPoster: 1, failed: 0 });
  assert.equal(listArchiveImages(dir).size, 3, 'the old image is kept: nothing is ever deleted');
});

test('fetch: with no local index it falls back to the archive\'s latest snapshot instead of downloading everything', async () => {
  const dir = archive('fetch-fallback');
  assertArchiveReady(dir);
  const image = storeImage(dir, Buffer.from('AAA'), 'image/jpeg');
  const latest: SnapshotManifest = { version: 1, createdAt: '2026-11-01T04:00:00.000Z', server: { machineIdentifier: 'MID' }, filters: null, counts: { items: 1, downloaded: 1, reused: 0, noPoster: 0, failed: 0 }, errors: [], items: [{ ...movie('1', 'Heat'), image }] };
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(latest));
  const d = downloader({});
  const set = await runFetch(ctx(), listOf([movie('1', 'Heat')]), { archiveDir: dir, indexFile: join(tmp, 'never-written-before.json'), download: d.download });
  assert.deepEqual(d.calls, []);
  assert.equal(set.counts.reused, 1);
  assert.deepEqual(set.items[0].image, image);
});

test('fetch: a path seen before whose image has gone from the archive is downloaded again', async () => {
  const dir = archive('fetch-missing-image');
  const indexFile = join(tmp, 'missing-image-index.json');
  const d1 = downloader({ '/library/metadata/1/thumb/1': 'AAA' });
  const set = await runFetch(ctx(), listOf([movie('1', 'Heat')]), { archiveDir: dir, indexFile, download: d1.download });
  rmSync(join(dir, set.items[0].image!.file));
  const d2 = downloader({ '/library/metadata/1/thumb/1': 'AAA' });
  const again = await runFetch(ctx(), listOf([movie('1', 'Heat')]), { archiveDir: dir, indexFile, download: d2.download });
  assert.equal(d2.calls.length, 1);
  assert.equal(again.counts.downloaded, 1);
  assert.ok(existsSync(join(dir, again.items[0].image!.file)));
});

test('fetch: a failed download is recorded and the rest carry on; a retry downloads only what is still missing', async () => {
  const dir = archive('fetch-failure');
  const indexFile = join(tmp, 'failure-index.json');
  const items = [movie('1', 'Heat'), movie('2', 'Broken'), movie('3', 'Ronin')];
  const d1 = downloader({ '/library/metadata/1/thumb/1': 'AAA', '/library/metadata/3/thumb/1': 'CCC' });
  const c = ctx();
  const set = await runFetch(c, listOf(items), { archiveDir: dir, indexFile, download: d1.download });
  assert.deepEqual(set.counts, { items: 3, downloaded: 2, reused: 0, noPoster: 0, failed: 1 });
  assert.deepEqual(set.errors, [{ ratingKey: '2', label: 'Broken (1999)', error: 'Plex HTTP 404 for /library/metadata/2/thumb/1' }]);
  assert.equal(set.items[1].image, null);
  assert.equal(posterSet.check(set).ok, true, 'one failure in a small library is tolerated: the snapshot is still recorded');
  // The retry: the two good ones come from the saved index.
  const d2 = downloader({ '/library/metadata/2/thumb/1': 'BBB' });
  const retry = await runFetch(ctx(), listOf(items), { archiveDir: dir, indexFile, download: d2.download });
  assert.deepEqual(d2.calls, ['/library/metadata/2/thumb/1']);
  assert.deepEqual(retry.counts, { items: 3, downloaded: 1, reused: 2, noPoster: 0, failed: 0 });
});

test('fetch: too many failures make the output fail its own check (Plex was unwell, not one bad poster)', async () => {
  const dir = archive('fetch-many-failures');
  const items = Array.from({ length: 30 }, (_, i) => movie(String(i + 1), `Film ${i + 1}`));
  const set = await runFetch(ctx(), listOf(items), { archiveDir: dir, indexFile: join(tmp, 'many-index.json'), download: downloader({}).download });
  assert.equal(set.counts.failed, 30);
  const verdict = posterSet.check(set);
  assert.equal(verdict.ok, false);
  assert.match(verdict.violations?.join(' ') ?? '', /Few enough posters failed/);
});

test('fetch: an archive that is not there fails before anything is downloaded or written', async () => {
  const d = downloader({ '/library/metadata/1/thumb/1': 'AAA' });
  const stale = join(tmp, 'fetch-stale');
  mkdirSync(stale);
  await assert.rejects(() => runFetch(ctx(), listOf([movie('1', 'Heat')]), { archiveDir: stale, indexFile: join(tmp, 'stale-index.json'), download: d.download }), /probably not mounted/);
  assert.deepEqual(d.calls, []);
  assert.deepEqual(readdirSync(stale), []);
});

// ── stage 3: record ──

test('record: writes the dated snapshot and latest.json, then reports what changed since the last one', async () => {
  const dir = archive('record');
  const indexFile = join(tmp, 'record-index.json');
  const week1 = await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin'), movie('3', 'Gone')]), { archiveDir: dir, indexFile, download: downloader({ '/library/metadata/1/thumb/1': 'AAA', '/library/metadata/2/thumb/1': 'BBB', '/library/metadata/3/thumb/1': 'CCC' }).download });
  const r1 = await runRecord(ctx(), week1, { archiveDir: dir, now: new Date('2026-11-01T04:00:00.000Z') });
  assert.equal(r1.previousSnapshot, null);
  assert.equal(r1.snapshotFile, 'snapshots/posters-2026-11-01T04-00-00-000Z.json');
  assert.deepEqual([r1.changed, r1.added, r1.removed, r1.changedPct], [0, 0, 0, 0]);
  assert.deepEqual(r1.images, { distinct: 3, bytes: 9 });
  const written = JSON.parse(readFileSync(join(dir, r1.snapshotFile), 'utf8')) as SnapshotManifest;
  assert.equal(written.version, 1);
  assert.equal(written.items.length, 3);
  assert.equal(readFileSync(join(dir, 'latest.json'), 'utf8'), readFileSync(join(dir, r1.snapshotFile), 'utf8'));
  assert.equal(backupReport.check(r1).ok, true);

  const week2 = await runFetch(ctx(), listOf([movie('1', 'Heat', 2), movie('2', 'Ronin', 2), movie('4', 'New')]), { archiveDir: dir, indexFile, download: downloader({ '/library/metadata/1/thumb/2': 'AAA', '/library/metadata/2/thumb/2': 'ZZZ', '/library/metadata/4/thumb/1': 'DDD' }).download });
  const c = ctx();
  const r2 = await runRecord(c, week2, { archiveDir: dir, now: new Date('2026-11-08T04:00:00.000Z'), selectedPoster: async () => 'metadata://posters/agent_x' });
  assert.equal(r2.previousSnapshot, '2026-11-01T04:00:00.000Z');
  assert.deepEqual([r2.compared, r2.changed, r2.added, r2.removed], [2, 1, 1, 1]);
  assert.equal(r2.changedPct, 50);
  assert.deepEqual(r2.changes.map((x) => x.label), ['Ronin (1999)'], 'Heat got a new path but the same bytes, so it did not change');
  assert.deepEqual(r2.addedSample, ['New (1999)']);
  assert.deepEqual(r2.removedSample, ['Gone (1999)']);
  assert.deepEqual(readdirSync(join(dir, 'snapshots')).sort(), ['posters-2026-11-01T04-00-00-000Z.json', 'posters-2026-11-08T04-00-00-000Z.json']);
  assert.equal(listArchiveImages(dir).size, 5, 'every image from both weeks is still there');
});

test('record: refuses to write a snapshot that names an image the archive does not hold', async () => {
  const dir = archive('record-missing');
  const set = await runFetch(ctx(), listOf([movie('1', 'Heat')]), { archiveDir: dir, indexFile: join(tmp, 'rm-index.json'), download: downloader({ '/library/metadata/1/thumb/1': 'AAA' }).download });
  rmSync(join(dir, set.items[0].image!.file));
  await assert.rejects(() => runRecord(ctx(), set, { archiveDir: dir }), /not in the archive.*could not be restored/);
  assert.equal(existsSync(join(dir, 'latest.json')), false);
  assert.deepEqual(readdirSync(join(dir, 'snapshots')), []);
});

test('record: a poster that failed to download is reported as a failure, not as a poster that changed', async () => {
  const dir = archive('record-failed');
  const indexFile = join(tmp, 'rf-index.json');
  const both = { '/library/metadata/1/thumb/1': 'AAA', '/library/metadata/2/thumb/1': 'BBB' };
  await runRecord(ctx(), await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin')]), { archiveDir: dir, indexFile, download: downloader(both).download }), { archiveDir: dir, now: new Date('2026-11-01T04:00:00.000Z') });
  // Next week Ronin has a new poster path that Plex cannot serve.
  const set = await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin', 2)]), { archiveDir: dir, indexFile, download: downloader(both).download });
  const r = await runRecord(ctx(), set, { archiveDir: dir, now: new Date('2026-11-08T04:00:00.000Z') });
  assert.equal(r.changed, 0);
  assert.equal(r.removed, 0);
  assert.equal(r.compared, 1);
  assert.deepEqual(r.failures.map((f) => f.label), ['Ronin (1999)']);
});

/** Run two backups of the same archive, a week apart, and return the second report. */
async function twoWeeks(name: string, before: PosterItem[], now: PosterItem[], bytes: Record<string, string>, selectedPoster: (key: string) => Promise<string | null>, askTimeoutMs?: number): Promise<BackupReport> {
  const dir = archive(name);
  const indexFile = join(tmp, `${name}-index.json`);
  const { download } = downloader(bytes);
  await runRecord(ctx(), await runFetch(ctx(), listOf(before), { archiveDir: dir, indexFile, download }), { archiveDir: dir, now: new Date('2026-12-13T04:00:00.000Z') });
  return runRecord(ctx(), await runFetch(ctx(), listOf(now), { archiveDir: dir, indexFile, download }), { archiveDir: dir, now: new Date('2026-12-20T04:00:00.000Z'), selectedPoster, askTimeoutMs });
}

test('record: says why each poster changed (the cases seen on the real library, 2026-12)', async () => {
  const at = (i: PosterItem, v: number, over: Partial<PosterItem> = {}): PosterItem => ({ ...i, thumb: `/library/metadata/${i.ratingKey}/thumb/${v}`, locked: true, ...over });
  const topBoy = { ...season('62457', 3), guid: 'local://62457' };
  const hill = movie('12303', 'King of the Hill');
  const mine = movie('1', 'Casino Royale');
  const online = movie('2', 'The Holiday');
  const gone = movie('3', 'Lost');
  const film = { ...movie('4', 'Home film'), guid: 'local://4' };
  const other = { ...movie('5', 'Elsewhere'), sectionId: '6', sectionTitle: 'Downloadable Library' };
  const still = movie('6', 'Still');
  const all = [topBoy, hill, mine, online, gone, film, other, still];
  const bytes: Record<string, string> = {};
  for (const i of all) { bytes[`/library/metadata/${i.ratingKey}/thumb/1`] = `old-${i.ratingKey}`; bytes[`/library/metadata/${i.ratingKey}/thumb/2`] = `new-${i.ratingKey}`; }
  const asked: string[] = [];
  const r = await twoWeeks('reasons', all.map((i) => at(i, 1)), [
    at(topBoy, 2, { guid: 'plex://season/6b20' }),       // matched at last: its locked upload was dropped
    at(hill, 2, { locked: false }),                        // the nightly refresh
    at(mine, 2),                                           // the owner's own upload
    at(online, 2),
    { ...gone, thumb: null, locked: true },
    at(film, 2, { guid: 'plex://movie/new' }),            // a re-matched FILM: no shared identity key left
    at(other, 2, { locked: false }),
    at(still, 1, { locked: false }),
  ], bytes, async (key) => { asked.push(key); return key === '1' ? `upload://posters/${sha1(Buffer.from('new-1'))}` : `metadata://posters/agent_${key}`; });

  assert.deepEqual(Object.fromEntries(r.changes.map((c) => [c.ratingKey, c.reason])), { 62457: 'rematched', 12303: 'unlocked', 1: 'uploaded', 2: 'online', 3: 'removed', 4: 'rematched', 5: 'unlocked' });
  assert.equal(r.changed, 7);
  assert.equal(r.watchedChanged, 6, 'the ignored library is recorded but does not count');
  assert.equal(r.changes.at(-1)?.ratingKey, '5', 'the ignored library is listed last, so the cap can only cut that');
  assert.deepEqual([r.added, r.removed], [0, 0], 'a re-matched film is one changed title, not one gone and one new');
  const tb = r.changes.find((c) => c.ratingKey === '62457')!;
  assert.deepEqual(tb.guidChange, { from: 'local://62457', to: 'plex://season/6b20' });
  assert.equal(tb.previousFile, `images/${sha1(Buffer.from('old-62457'))}.jpg`);
  assert.equal(asked.includes('6'), false, 'Plex is only asked about posters that changed');
  assert.deepEqual(r.unlocked, { count: 2, sample: ['King of the Hill (1999)', 'Still (1999)'] });
});

test('classifyChange: one of Plex\'s own images filed under upload:// is not an upload by the owner', () => {
  const img = (s: string) => ({ sha1: s, file: `images/${s}.jpg`, bytes: 1, contentType: 'image/jpeg' });
  const a = { ...movie('1', 'Heat'), image: img('aaa') };
  const b = { ...movie('1', 'Heat'), locked: true, image: img('bbb') };
  assert.equal(classifyChange(a, b, 'upload://posters/bbb'), 'uploaded');
  assert.equal(classifyChange(a, b, 'upload://posters/tv.plex.agents.series_bbb'), 'online');
  assert.equal(classifyChange(a, b, undefined), 'unknown');
  // A title matched again whose new poster the owner then uploaded: that is theirs.
  assert.equal(classifyChange(a, { ...b, guid: 'plex://movie/other' }, 'upload://posters/bbb'), 'uploaded');
  assert.equal(classifyChange(a, { ...b, guid: 'plex://movie/other' }, undefined), 'rematched');
});

test('record: a Plex that does not answer costs the reasons, not the snapshot or the alert', async () => {
  const films = Array.from({ length: 20 }, (_, i) => movie(String(i + 1), `Film ${i + 1}`));
  const bytes: Record<string, string> = {};
  for (const f of films) { bytes[`/library/metadata/${f.ratingKey}/thumb/1`] = `o${f.ratingKey}`; bytes[`/library/metadata/${f.ratingKey}/thumb/2`] = `n${f.ratingKey}`; }
  let asked = 0;
  const r = await twoWeeks('silent-plex', films, films.map((f) => ({ ...f, thumb: `/library/metadata/${f.ratingKey}/thumb/2` })), bytes, () => { asked++; return new Promise(() => {}); }, 10);
  assert.equal(r.watchedChanged, 20);
  assert.ok(r.changes.every((c) => c.reason === 'unknown'));
  assert.ok(asked <= 8, `stopped asking early (asked ${asked} times)`);
  assert.equal(r.unlocked.count, 0, 'an unknown lock is not reported as unlocked');
});

test('record: a poster that failed to download last time is not a change when it can be read again', async () => {
  const dir = archive('failed-then-back');
  const indexFile = join(tmp, 'ftb-index.json');
  const files: Record<string, string> = { '/library/metadata/1/thumb/1': 'AAA' };
  const week1 = await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin')]), { archiveDir: dir, indexFile, download: downloader(files).download });
  await runRecord(ctx(), week1, { archiveDir: dir, now: new Date('2026-12-13T04:00:00.000Z') });
  files['/library/metadata/2/thumb/1'] = 'BBB';
  const week2 = await runFetch(ctx(), listOf([movie('1', 'Heat'), movie('2', 'Ronin')]), { archiveDir: dir, indexFile, download: downloader(files).download });
  const r = await runRecord(ctx(), week2, { archiveDir: dir, now: new Date('2026-12-20T04:00:00.000Z'), selectedPoster: async () => null });
  assert.equal(r.changed, 0);
});

// ── stage 4: alert ──

const change = (name: string, reason: ChangeReason, library = 'Films'): PosterChange => ({ label: name, library, reason, type: 'movie', ratingKey: name, from: 'a', to: 'b', file: null, previousFile: null, guidChange: null, locked: true });
const report = (createdAt: string, changes: PosterChange[], over: Partial<BackupReport> = {}): BackupReport => ({
  createdAt, snapshotFile: 'snapshots/x.json', previousSnapshot: '2026-11-01T04:00:00.000Z',
  counts: { items: 1000, downloaded: 0, reused: 1000, noPoster: 0, failed: 0 }, images: { distinct: 900, bytes: 1 },
  compared: 1000, changed: changes.length, watchedChanged: changes.filter((c) => c.library !== 'Downloadable Library').length, added: 0, removed: 0, changedPct: 0,
  changes, unlocked: { count: 0, sample: [] }, addedSample: [], removedSample: [], failures: [], ...over,
});
function pusher(ok = true) {
  const sent: Announcement[] = [];
  return { sent, ctx: announcingContext(sent, { fails: !ok }) };
}
const limits = { minChanged: plexPostersConfig.alertMinChanged() };

test('alert: silent when nothing changed, on the first snapshot, and for an ignored library', async () => {
  const p = pusher();
  assert.equal((await runAlert(p.ctx, report('2026-11-08T04:00:00.000Z', []), limits)).alerted, false);
  assert.equal((await runAlert(p.ctx, report('2026-11-08T04:00:00.000Z', [], { previousSnapshot: null }), limits)).alerted, false);
  assert.equal((await runAlert(p.ctx, report('2026-11-08T04:00:00.000Z', [change('Uncle / Season 1', 'unlocked', 'Downloadable Library')]), limits)).alerted, false);
  assert.deepEqual(p.sent, []);
});

test('alert: ONE poster changing is enough, at high priority, naming it, the reason and the snapshot to restore from', async () => {
  assert.equal(limits.minChanged, 1);
  const p = pusher();
  const one = report('2026-11-15T04:00:00.000Z', [change('Top Boy (2011) / Season 3', 'rematched')]);
  const d = await runAlert(p.ctx, one, limits);
  assert.deepEqual([d.alerted, d.changed, d.unexpected], [true, 1, 1]);
  assert.equal(p.sent.length, 1);
  assert.equal(p.sent[0].priority, 'high');
  assert.match(p.sent[0].title, /1 changed without an upload/);
  assert.match(p.sent[0].body, /matched these again.*\(1\): Top Boy \(2011\) \/ Season 3/);
  assert.match(p.sent[0].body, /snapshots\/posters-2026-11-01T04-00-00-000Z\.json/, 'the PREVIOUS snapshot, not latest.json');
  assert.equal(getWorkItem(ALERT_JOB, '2026-11-15T04:00:00.000Z')?.status, 'success');
  // The stage is retried (or run again): no second push.
  assert.equal((await runAlert(p.ctx, one, limits)).alerted, true);
  assert.equal(p.sent.length, 1);
});

test('alert: a week of the owner\'s own uploads is told at normal priority, with nothing to restore', async () => {
  const p = pusher();
  const d = await runAlert(p.ctx, report('2026-11-16T04:00:00.000Z', [change('Chef', 'uploaded'), change('Speed', 'uploaded')]), limits);
  assert.deepEqual([d.alerted, d.changed, d.unexpected], [true, 2, 0]);
  assert.equal(p.sent[0].priority, 'default');
  assert.match(p.sent[0].title, /2 new uploads/);
  assert.match(p.sent[0].body, /probably yours \(2\): Chef, Speed/);
  assert.doesNotMatch(p.sent[0].body, /restore/);
});

test('alert: a very large change still fits in one push, unexpected changes first', async () => {
  const p = pusher();
  const many = Array.from({ length: 300 }, (_, i) => change(`A film with quite a long title, number ${i}`, (['rematched', 'unlocked', 'online', 'removed', 'unknown', 'uploaded'] as const)[i % 6]));
  await runAlert(p.ctx, report('2026-11-17T04:00:00.000Z', many), limits);
  assert.ok(p.sent[0].body.length < 4000, `${p.sent[0].body.length} characters`);
  assert.match(p.sent[0].body, /and 40 more/);
  assert.ok(p.sent[0].body.indexOf('matched these again') < p.sent[0].body.indexOf('probably yours'));
});

test('alert: an alert that cannot be saved fails the stage and leaves it free to try again', async () => {
  const p = pusher(false);
  await assert.rejects(() => runAlert(p.ctx, report('2026-11-22T04:00:00.000Z', [change('Heat', 'online')]), limits), /could not save the announcement/);
  assert.equal(getWorkItem(ALERT_JOB, '2026-11-22T04:00:00.000Z'), undefined);
});

// ── config ──

test('config: under test the archive folder is never taken from the environment', () => {
  const saved = process.env.PLEX_POSTER_ARCHIVE_DIR;
  process.env.PLEX_POSTER_ARCHIVE_DIR = '/Volumes/some-real-share/posters';
  try {
    assert.equal(plexPostersConfig.archiveDir(), '');
  } finally {
    if (saved === undefined) delete process.env.PLEX_POSTER_ARCHIVE_DIR;
    else process.env.PLEX_POSTER_ARCHIVE_DIR = saved;
  }
  assert.equal(plexPostersConfig.listOut.includes('/src/workflows/plex-posters/data/'), false, 'working files go to a scratch folder under test');
});

test('each archive step logs before it starts, how long it took, and a failure', async () => {
  const c = ctx();
  let logsWhenRunning = 0;
  assert.equal(await archiveStep(c, 'listing the images', () => { logsWhenRunning = c.logs.length; return 7; }), 7);
  assert.equal(logsWhenRunning, 1, 'the start line is out before the work begins, so a hang names its step');
  assert.match(c.logs[1], /^Archive: listing the images: done in \d+\.\ds$/);
  await assert.rejects(() => archiveStep(c, 'reading latest.json', () => { throw new Error('share gone'); }), /share gone/);
  assert.match(c.logs[3], /^Archive: reading latest\.json: failed after \d+\.\ds: share gone$/);
});
