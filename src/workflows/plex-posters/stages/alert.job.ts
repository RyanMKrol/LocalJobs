import { defineStage } from '../../../engine/index.js';
import { plexPostersConfig } from '../config.js';
import { alertDigest, backupReport } from '../contracts.js';
import { runAlert } from './alert.js';

export default defineStage({
  name: 'plex-posters-alert',
  description:
    'Last stage of the Plex poster backup: tells the owner which posters changed. It announces it once ' +
    'whenever any poster in a looked-after library is different from the previous snapshot ' +
    '(PLEX_POSTER_ALERT_MIN raises the number that takes; PLEX_POSTER_IGNORE_LIBRARIES names the ' +
    'libraries to leave out). The message groups the titles by why their poster changed: Plex matched ' +
    'the title again, the poster was not locked, an online poster took over, or the owner uploaded a ' +
    'new one. It is high priority unless every change is an upload, and it names the snapshot that ' +
    'still has the old posters. A ledger row keyed by the snapshot\'s timestamp is saved with ' +
    'the message, so a retry cannot announce it twice. When nothing changed it says nothing. If any posters ' +
    'could not be downloaded this run, it fails after recording its result, naming them, so the run ' +
    'ends as a warning even though the snapshot itself was written.',
  timeoutMs: 60_000,
  maxRetries: 1,
  inputs: { report: { artifact: backupReport } },
  outputs: { digest: { artifact: alertDigest } },
  describeItem: (d) => ({
    title: String(d.name ?? ''),
    fields: typeof d.changed === 'number' ? [{ label: 'Changed', value: String(d.changed) }, { label: 'Not an upload', value: String(d.unexpected ?? '') }] : [],
  }),
  async run(ctx) {
    const report = ctx.input('report').read();
    const digest = await runAlert(ctx, report, { minChanged: plexPostersConfig.alertMinChanged() });
    ctx.output('digest').write(digest);
    if (report.failures.length > 0) {
      const names = report.failures.slice(0, 10).map((f) => f.label).join(', ');
      throw new Error(`${report.failures.length} poster(s) could not be downloaded and are missing from this snapshot: ${names}${report.failures.length > 10 ? ', ...' : ''}`);
    }
  },
});
