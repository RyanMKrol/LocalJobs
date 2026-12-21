import { defineStage } from '../../../engine/index.js';
import { vaultIndexResult } from '../index-contracts.js';
import { runVaultIndex } from './build-index.js';
import { vaultExportResult } from './export.job.js';

export default defineStage({
  name: 'vault-sync-index',
  description: 'Writes an _index.tsv into each data folder of the vault (Places, Perfumes, Plex/Movies, Plex/TV and ' +
    'the four Reviews folders) once the copies are done, so a question can be narrowed down with one search ' +
    'instead of hundreds of file reads. Each index is a tab-separated table with a header, one row per file ' +
    'sorted by path, and the facts questions filter on most, including ones that only appear in the body of a ' +
    'profile such as a film\'s runtime or a place\'s opening hours. Plex rows also carry the owner\'s own rating ' +
    'and review date, matched on the TMDB id. The tables are rebuilt from the files in the vault on every run ' +
    'and replaced in one step; one that has not changed is left alone. The diary is never read or indexed.',
  timeoutMs: 300_000,
  maxRetries: 2,
  inputs: { exported: { artifact: vaultExportResult } },
  outputs: { indexes: { artifact: vaultIndexResult } },
  async run(ctx) {
    const exported = ctx.input('exported').read();
    ctx.log(`The export copied ${exported.synced} file(s) and left ${exported.unchanged} unchanged.`);
    ctx.output('indexes').write(runVaultIndex(ctx));
  },
});
