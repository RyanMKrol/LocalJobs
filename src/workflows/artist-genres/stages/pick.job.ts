import { defineStage } from '../../../engine/index.js';
import { artistGenresConfig as cfg } from '../config.js';
import { genreCandidates, genrePicks } from '../contracts.js';
import { PICK_JOB, runPick } from './pick.js';

export default defineStage({
  name: PICK_JOB,
  description:
    'Asks Claude, in one call for up to twenty artists, to choose three genres for each from the MusicBrainz ' +
    'candidates, ordered from broad to specific. The reply is checked: exactly three, all different, all from the ' +
    'candidates. Only when an artist has fewer than three candidates may Claude supply the missing ones, and the result ' +
    'is then marked unverified. An artist whose answer fails the check is tried again. A Claude usage limit stops the ' +
    'stage politely and the next run carries on. The candidates are kept with each result.',
  timeoutMs: 1_200_000,
  maxRetries: 2,
  inputs: { candidates: { artifact: genreCandidates } },
  outputs: { picks: { artifact: genrePicks, location: () => cfg.picksFile, cumulative: true } },
  describeItem: (d) => ({ title: String(d.name ?? ''), fields: [{ label: 'Genres', value: String(d.genres ?? '') }] }),
  async run(ctx) {
    await runPick(ctx, ctx.input('candidates').read());
  },
});
