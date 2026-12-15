import { push as realPush } from '../../../core/notifier.js';
import { isIgnoredLibrary } from '../../../core/plex-posters.js';
import { isWorkItemDone, markWorkItem } from '../../../db/store.js';
import type { JobContext } from '../../../engine/index.js';
import type { AlertDigest } from '../contracts.js';
import { snapshotFileName } from '../lib.js';
import type { BackupReport, ChangeReason } from '../types.js';

export const ALERT_JOB = 'plex-posters-alert';

/** A push function shaped like core/notifier `push` (injectable for tests). */
export type PushFn = (title: string, body: string, opts?: { priority?: string; tags?: string; job?: string }) => Promise<{ ok: boolean; error?: string }>;

/** What each reason means to the owner. Everything but an upload is something they did not obviously do. */
const REASON_HEADINGS: [ChangeReason, string][] = [
  ['rematched', 'Plex matched these again and dropped their posters'],
  ['unlocked', 'Not locked, so Plex replaced them'],
  ['online', 'Now showing a poster from online'],
  ['removed', 'No poster any more'],
  ['unknown', 'Changed, reason not known'],
  ['uploaded', 'New uploads, probably yours'],
];
/** Titles named under each heading. A push is cut off at about 4,000 characters. */
const NAMED_PER_REASON = 10;

/**
 * Send ONE push whenever any poster in a looked-after library changed since the
 * previous snapshot. Posters are locked, so none is expected to change unless the
 * owner changed it: this used to wait for 20% of the library, and stayed silent
 * while Plex replaced posters a few at a time.
 *
 * The push says which changes look like the owner's own uploads and which do not,
 * and is high priority only when there is one that does not.
 *
 * The ledger here is a "have I already alerted about this snapshot?" record, keyed
 * by the snapshot's timestamp, so a retry of this stage cannot send the push twice.
 */
export async function runAlert(
  ctx: JobContext,
  report: BackupReport,
  opts: { minChanged: number; ignoredLibraries?: string[]; push?: PushFn },
): Promise<AlertDigest> {
  const push = opts.push ?? realPush;
  const changes = report.changes.filter((c) => !isIgnoredLibrary(c.library, opts.ignoredLibraries));
  const changed = report.watchedChanged;
  const uploads = changes.filter((c) => c.reason === 'uploaded').length;
  const unexpected = changed - uploads;
  const base = { changed, unexpected };
  ctx.log(`plex-posters-alert starting: ${changed} poster(s) changed in looked-after libraries (${report.changed} in all), ${unexpected} of them not an upload; alerting from ${opts.minChanged}`);

  if (!report.previousSnapshot) {
    ctx.log('First snapshot: nothing to compare, no alert');
    return { alerted: false, ...base, reason: 'the first snapshot has nothing to be compared with' };
  }
  if (changed < opts.minChanged) {
    ctx.log(changed === 0 ? 'No poster changed: no alert' : 'Below the threshold: no alert');
    return { alerted: false, ...base, reason: changed === 0 ? 'no poster changed' : `${changed} changed, fewer than the ${opts.minChanged} set by PLEX_POSTER_ALERT_MIN` };
  }
  const reason = `${changed} poster${changed === 1 ? '' : 's'} changed since ${report.previousSnapshot.slice(0, 10)}, ${unexpected} of them not an upload`;
  if (isWorkItemDone(ALERT_JOB, report.createdAt, 1)) {
    ctx.log(`Already alerted about the snapshot of ${report.createdAt}: not sending again`);
    return { alerted: true, ...base, reason: `${reason} (already announced)` };
  }

  const groups = REASON_HEADINGS.flatMap(([key, heading]) => {
    const names = changes.filter((c) => c.reason === key).map((c) => c.label);
    if (names.length === 0) return [];
    return [`${heading} (${names.length}): ${names.slice(0, NAMED_PER_REASON).join(', ')}${names.length > NAMED_PER_REASON ? `, and ${names.length - NAMED_PER_REASON} more` : ''}`];
  });
  // latest.json already holds the NEW posters by now, so the old ones have to be
  // asked for by the name of the snapshot before it.
  const restore = unexpected > 0 ? [`The old posters are in snapshots/${snapshotFileName(report.previousSnapshot)}. To put one back: scripts/plex-posters-restore.ts --snapshot <that file> --match "<title>"`] : [];
  const sent = await push(
    unexpected > 0 ? `Plex posters: ${unexpected} changed without an upload` : `Plex posters: ${changed} new upload${changed === 1 ? '' : 's'}`,
    [...groups, ...restore].join('\n'),
    { priority: unexpected > 0 ? 'high' : 'default', tags: unexpected > 0 ? 'warning,frame_with_picture' : 'frame_with_picture', job: ALERT_JOB },
  );
  if (!sent.ok) throw new Error(`the alert could not be sent: ${sent.error ?? 'unknown error'}`);
  markWorkItem(ALERT_JOB, report.createdAt, 'success', { detail: { name: `Alert: ${reason}`, changed, unexpected } });
  ctx.log(`Alert sent: ${reason}`, unexpected > 0 ? 'warn' : 'info');
  return { alerted: true, ...base, reason };
}
