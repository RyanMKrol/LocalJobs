import { defineStage, fromChecks, inlineArtifact } from '../../../engine/index.js';
import { runWatch, type WatchResult } from './check.js';

const watchResult = inlineArtifact<WatchResult>({
  key: 'spotify-watch',
  description: 'Whether the Spotify play log is up to date.',
  check: (v) => fromChecks([
    { label: 'reached a verdict', ok: ['not-connected', 'ok', 'late'].includes(v?.state), actual: String(v?.state) },
  ]),
  summary: (v) => ({
    'not-connected': 'Spotify is not connected yet',
    ok: `Up to date: last good poll ${v.lastGoodPollAt}`,
    late: `Late: last good poll ${v.lastGoodPollAt}${v.problem ? ` (${v.problem})` : ''}`,
  })[v.state],
});

export default defineStage({
  name: 'spotify-watch-check',
  description:
    'Reads when the spotify-plays workflow last polled Spotify successfully. If that is more than two hours ago at two ' +
    'checks in a row, it sends one push with the last error, or says that the poll has not been running. It says nothing ' +
    'more until a poll succeeds. Having no new plays is not a problem and is never reported. It does not contact Spotify.',
  timeoutMs: 60_000,
  maxRetries: 1,
  outputs: { result: { artifact: watchResult } },
  async run(ctx) {
    ctx.output('result').write(await runWatch(ctx));
  },
});
