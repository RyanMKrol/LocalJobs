import { join } from 'node:path';
import { isIgnoredLibrary, selectedPosterKey } from '../../../core/plex-posters.js';
import { writeFileAtomic, type JobContext } from '../../../engine/index.js';
import { CHANGE_LIST_CAP, archiveStep, assertArchiveReady, classifyChange, diffSnapshots, identityKey, label, listArchiveImages, mapPool, readManifest, snapshotFileName } from '../lib.js';
import type { BackupReport, PosterChange, PosterSet, SnapshotManifest } from '../types.js';

/** After this many questions Plex did not answer, stop asking. */
const GIVE_UP_AFTER = 4;

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Write this backup's snapshot into the archive and work out what changed since
 * the previous one.
 *
 * The snapshot is only written once every image it names is really in the
 * archive: a snapshot that points at a missing file would be a backup that cannot
 * be restored. The dated file is written first and `latest.json` second, so a
 * kill in between leaves the old `latest.json` whole and the next run compares
 * against it again.
 *
 * For each poster that changed it asks Plex which picture is selected now, to say
 * whether the owner uploaded it or Plex put it there. That is a read, and a failure
 * only makes the reason "unknown". It happens BEFORE the snapshot is written, and
 * gives up quickly when Plex does not answer: an attempt killed after writing
 * latest.json would be retried against its own snapshot, find no change, and the
 * alert would be lost.
 */
export async function runRecord(ctx: JobContext, set: PosterSet, opts: { archiveDir: string; now?: Date; selectedPoster?: (ratingKey: string) => Promise<string | null>; askTimeoutMs?: number; ignoredLibraries?: string[] }): Promise<BackupReport> {
  const { archiveDir } = opts;
  const selectedPoster = opts.selectedPoster ?? selectedPosterKey;
  const watched = (library: string) => !isIgnoredLibrary(library, opts.ignoredLibraries);
  ctx.log(`plex-posters-record starting: ${set.items.length} title(s), archive at ${archiveDir || '(not set)'}`);
  await archiveStep(ctx, 'checking that the share is mounted', () => assertArchiveReady(archiveDir));
  const archived = await archiveStep(ctx, 'listing the images', () => listArchiveImages(archiveDir));
  const missing = set.items.filter((i) => i.image && !archived.has(i.image.file));
  if (missing.length > 0) {
    throw new Error(
      `${missing.length} poster image(s) named by this backup are not in the archive (first: ${missing[0].image!.file}). ` +
        'Not recording a snapshot that could not be restored.',
    );
  }
  ctx.log(`Every image this snapshot names is in the archive (${archived.size} image(s) held in total)`);

  const previous = await archiveStep(ctx, 'reading latest.json', () => readManifest(join(archiveDir, 'latest.json')));
  // A title whose poster failed to download is left out of the comparison on both
  // sides: it is recorded with no image, and that is a failure to report (the
  // alert stage does), not a poster that changed.
  const failedKeys = new Set(set.errors.map((e) => e.ratingKey));
  const failedIds = new Set(set.items.filter((i) => failedKeys.has(i.ratingKey)).map(identityKey));
  const diff = previous
    ? diffSnapshots(previous.items.filter((i) => !failedIds.has(identityKey(i))), set.items.filter((i) => !failedKeys.has(i.ratingKey)))
    : { compared: 0, changed: [], added: [], removed: [] };
  // A title whose poster could not be downloaded LAST time has no image to compare
  // with. Having one again is not a change (that run already failed, naming it).
  const unknownBefore = new Set((previous?.errors ?? []).map((e) => e.ratingKey));
  diff.changed = diff.changed.filter(({ before }) => !(before.image === null && unknownBefore.has(before.ratingKey)));
  // Looked-after libraries first, so that the cap below can only ever cut the others.
  const changedPairs = [...diff.changed].sort((a, b) => Number(watched(b.now.sectionTitle)) - Number(watched(a.now.sectionTitle)));
  const changes: PosterChange[] = new Array(Math.min(changedPairs.length, CHANGE_LIST_CAP));
  let unanswered = 0;
  await mapPool(changedPairs.slice(0, CHANGE_LIST_CAP), 4, async ({ before, now }, i) => {
    let selected: string | null | undefined;
    if (now.image && unanswered < GIVE_UP_AFTER) {
      try {
        selected = await withTimeout(selectedPoster(now.ratingKey), opts.askTimeoutMs ?? 20_000);
      } catch (e) {
        unanswered++;
        if (unanswered === GIVE_UP_AFTER) ctx.log(`  Plex has not answered ${GIVE_UP_AFTER} times: the remaining reasons are recorded as unknown`, 'warn');
        ctx.log(`  could not ask Plex where the poster of ${label(now)} came from: ${e instanceof Error ? e.message : e}`, 'warn');
      }
    }
    changes[i] = {
      label: label(now),
      library: now.sectionTitle,
      reason: classifyChange(before, now, selected),
      type: now.type,
      ratingKey: now.ratingKey,
      from: before.image?.sha1 ?? null,
      to: now.image?.sha1 ?? null,
      file: now.image?.file ?? null,
      previousFile: before.image?.file ?? null,
      guidChange: before.guid !== now.guid ? { from: before.guid, to: now.guid } : null,
      locked: now.locked ?? null,
    };
  });
  const unlocked = set.items.filter((i) => i.thumb && i.locked === false && watched(i.sectionTitle));

  const createdAt = (opts.now ?? new Date()).toISOString();
  const manifest: SnapshotManifest = {
    version: 1,
    createdAt,
    server: set.server,
    filters: null,
    counts: set.counts,
    errors: set.errors,
    items: set.items,
  };
  const snapshotFile = `snapshots/${snapshotFileName(createdAt)}`;
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  await archiveStep(ctx, `writing ${snapshotFile}`, () => writeFileAtomic(join(archiveDir, snapshotFile), json));
  await archiveStep(ctx, 'writing latest.json', () => writeFileAtomic(join(archiveDir, 'latest.json'), json));
  ctx.log(`Wrote ${snapshotFile} and latest.json (${(json.length / 1_000_000).toFixed(1)} MB each)`);

  const distinct = new Map<string, number>();
  for (const item of set.items) if (item.image) distinct.set(item.image.sha1, item.image.bytes);
  const images = { distinct: distinct.size, bytes: [...distinct.values()].reduce((a, b) => a + b, 0) };

  if (set.counts.failed > 0) {
    ctx.log(`${set.counts.failed} poster(s) could not be downloaded and are recorded with no image:`, 'warn');
    for (const e of set.errors) ctx.log(`  ${e.label}: ${e.error}`, 'warn');
  }
  const report: BackupReport = {
    createdAt,
    snapshotFile,
    previousSnapshot: previous?.createdAt ?? null,
    counts: set.counts,
    images,
    compared: diff.compared,
    changed: diff.changed.length,
    added: diff.added.length,
    removed: diff.removed.length,
    changedPct: diff.compared > 0 ? Math.round((diff.changed.length / diff.compared) * 1000) / 10 : 0,
    watchedChanged: changedPairs.filter((c) => watched(c.now.sectionTitle)).length,
    changes,
    unlocked: { count: unlocked.length, sample: unlocked.slice(0, 50).map(label) },
    addedSample: diff.added.slice(0, 50),
    removedSample: diff.removed.slice(0, 50),
    failures: set.errors,
  };

  if (!previous) {
    ctx.log('This is the first snapshot in the archive, so there is nothing to compare it with');
  } else {
    ctx.log(`Compared with the snapshot of ${previous.createdAt}: ${report.changed} of ${report.compared} poster(s) changed (${report.changedPct}%), ${report.added} title(s) new, ${report.removed} gone`);
    for (const c of changes.slice(0, 40)) ctx.log(`  changed: ${c.label} (${c.library}): ${c.reason}${c.guidChange ? `, matched again: ${c.guidChange.from} -> ${c.guidChange.to}` : ''}`, c.reason === 'uploaded' ? 'info' : 'warn');
    if (diff.changed.length > 40) ctx.log(`  ...and ${diff.changed.length - 40} more`);
    for (const a of diff.added.slice(0, 20)) ctx.log(`  new: ${a}`);
    if (diff.added.length > 20) ctx.log(`  ...and ${diff.added.length - 20} more new`);
    for (const r of diff.removed.slice(0, 20)) ctx.log(`  gone: ${r}`);
    if (diff.removed.length > 20) ctx.log(`  ...and ${diff.removed.length - 20} more gone`);
  }
  ctx.log(`${unlocked.length} poster(s) in looked-after libraries are not locked${unlocked.length ? `: ${unlocked.slice(0, 20).map(label).join(', ')}${unlocked.length > 20 ? ', ...' : ''}` : ''}`);
  ctx.log(`plex-posters-record complete: ${images.distinct} distinct image(s), ${(images.bytes / 1_000_000_000).toFixed(2)} GB referenced by this snapshot`);
  ctx.progress(100, `${set.counts.items} posters recorded`);
  return report;
}
