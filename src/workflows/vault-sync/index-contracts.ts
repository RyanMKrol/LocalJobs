import { fromChecks, inlineArtifact } from '../../engine/index.js';
import type { VaultIndexResult } from './stages/build-index.js';

/** One entry per folder index written into the vault, with its row count. */
export const vaultIndexResult = inlineArtifact<VaultIndexResult>({
  key: 'vault-index-result',
  description: 'The _index.tsv files in the vault after this run: one per data folder, with how many files each one lists.',
  check: (v) => fromChecks([
    { label: 'lists the folders', ok: Array.isArray(v?.folders), actual: Array.isArray(v?.folders) ? `${v.folders.length} folder(s)` : 'no list' },
    {
      label: 'one row per file in every folder',
      ok: Array.isArray(v?.folders) && v.folders.every((f) => f.rows === f.files),
      actual: Array.isArray(v?.folders) ? v.folders.filter((f) => f.rows !== f.files).map((f) => f.folder).join(', ') || 'all match' : 'no list',
    },
  ]),
  summary: (v) => `${v.folders.length} index(es), ${v.folders.reduce((n, f) => n + f.rows, 0)} row(s)`,
  items: (v) => v.folders.map((f) => ({
    id: f.folder,
    title: f.folder,
    fields: [
      { label: 'Rows', value: String(f.rows) },
      { label: 'Result', value: f.action },
    ],
  })),
});
