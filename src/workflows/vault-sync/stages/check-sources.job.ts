import { defineStage, fromChecks, inlineArtifact } from '../../../engine/index.js';
import { vaultIndexResult } from '../index-contracts.js';
import { runSourceCheck, type SourceCheckResult } from './check-sources.js';

const sourceCheckResult = inlineArtifact<SourceCheckResult>({
  key: 'vault-source-check',
  description: 'How many source workflows were checked, and which are still behind from a failure already reported.',
  check: (v) => fromChecks([{ label: 'has a count', ok: typeof v?.checked === 'number', actual: `${v?.checked} checked` }]),
  summary: (v) => `${v.checked} checked, ${v.behind.length} behind`,
});

export default defineStage({
  name: 'vault-sync-check-sources',
  description: 'Looks at how the latest run of each of the five source workflows ended. The copy only takes items a ' +
    'source finished, so a source that broke would otherwise leave this workflow looking fine while its folder ' +
    'quietly goes stale. If any source failed or was partial since the last sync, this stage fails and names it, ' +
    'which makes the whole run partial. The files that were ready have already been copied and indexed by then. ' +
    'A failure is reported by one run only, so a monthly source that broke does not flag every daily sync after it.',
  quietFailure: true, // the source that broke has sent its own notification
  timeoutMs: 60_000,
  maxRetries: 0, // the sources' history will not change in the next few seconds
  inputs: { indexes: { artifact: vaultIndexResult } },
  outputs: { sources: { artifact: sourceCheckResult } },
  async run(ctx) {
    ctx.log(`The vault is up to date (${ctx.input('indexes').read().folders.length} folder(s) indexed). Checking its sources.`);
    ctx.output('sources').write(runSourceCheck(ctx));
  },
});
