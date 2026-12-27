import { defineStage } from '../../../engine/index.js';
import { collectionCheckConfig } from '../config.js';
import { collectionDigest, collectionReport, collectionSuggestions } from '../contracts.js';
import { runNotify } from './notify.js';

export default defineStage({
  name: 'plex-collections-notify',
  description:
    'Tells the owner about each film that may belong in a collection, once. It announces the film and ' +
    'collection pairs it has not announced before, in one notification when the run ends, and rewrites ' +
    'the markdown report with everything that is still open. Its ledger only remembers what has been ' +
    'announced, keyed by collection and TMDB id. It also says, once, when a collection named in rules.ts ' +
    'is no longer in Plex, because its rule would otherwise stop working unnoticed. It never changes a ' +
    'collection.',
  timeoutMs: 120_000,
  maxRetries: 3,
  inputs: { suggestions: { artifact: collectionSuggestions } },
  outputs: {
    report: { artifact: collectionReport, location: () => collectionCheckConfig.reportOut },
    digest: { artifact: collectionDigest },
  },
  describeItem: (d) => ({
    title: String(d.name ?? ''),
    fields: typeof d.reason === 'string' ? [{ label: 'Why', value: d.reason }] : [],
  }),
  async run(ctx) {
    ctx.output('digest').write(runNotify(ctx, ctx.input('suggestions').read(), collectionCheckConfig.reportOut));
  },
});
