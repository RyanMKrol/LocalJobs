import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { JobContext } from '../../../core/types.js';
import { writeFileAtomic } from '../../../engine/fsjson.js';
import { vaultSyncConfig } from '../config.js';
import {
  INDEX_FILE,
  INDEX_SPECS,
  cell,
  duplicatePaths,
  parseFrontmatter,
  renderIndex,
  reviewsByTmdbId,
  type IndexSpec,
  type ParsedFile,
} from '../index-lib.js';

export interface FolderIndex {
  folder: string;
  /** Profiles in the folder. */
  files: number;
  /** Data rows in its index: always the same number. */
  rows: number;
  bytes: number;
  /** Files with no frontmatter, which get a row holding only their path. */
  noFrontmatter: number;
  action: 'written' | 'unchanged' | 'would write';
}

export interface VaultIndexResult { folders: FolderIndex[] }

function readFolder(vaultDir: string, folder: string): { files: ParsedFile[]; noFrontmatter: number } {
  let noFrontmatter = 0;
  const files = readdirSync(join(vaultDir, folder), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'CLAUDE.md' && !e.name.startsWith('.'))
    .map((e): ParsedFile => {
      const path = `${folder}/${e.name}`;
      const md = readFileSync(join(vaultDir, path), 'utf8');
      const parsed = parseFrontmatter(md);
      if (!parsed) noFrontmatter += 1;
      return { path, fm: parsed?.fm ?? {}, body: parsed?.body ?? md };
    });
  return { files, noFrontmatter };
}

/** Build one folder's index and, unless `apply` is false, save it. Null when the folder does not exist. */
export function indexFolder(vaultDir: string, spec: IndexSpec, apply: boolean): FolderIndex | null {
  if (!existsSync(join(vaultDir, spec.folder))) return null;
  const { files, noFrontmatter } = readFolder(vaultDir, spec.folder);
  const joined = (folder?: string) => (folder && existsSync(join(vaultDir, folder)) ? readFolder(vaultDir, folder).files : []);
  const content = renderIndex(spec, files, {
    reviews: reviewsByTmdbId(joined(spec.reviewsFrom)),
    plexIds: new Set(joined(spec.plexFrom).map((f) => cell(f.fm.tmdb_id)).filter(Boolean)),
    duplicates: spec.reviewsFrom ? duplicatePaths(files) : new Set(),
  });

  const target = join(vaultDir, spec.folder, INDEX_FILE);
  const same = existsSync(target) && readFileSync(target, 'utf8') === content;
  if (!same && apply) writeFileAtomic(target, content);
  return {
    folder: spec.folder,
    files: files.length,
    rows: content.trimEnd().split('\n').length - 1,
    bytes: Buffer.byteLength(content),
    noFrontmatter,
    action: same ? 'unchanged' : apply ? 'written' : 'would write',
  };
}

export function describeIndex(r: FolderIndex): string {
  return `${r.folder}/${INDEX_FILE}: ${r.rows} row(s) for ${r.files} file(s), ${Math.round(r.bytes / 1024)} KB, ${r.action}` +
    (r.noFrontmatter ? `, ${r.noFrontmatter} file(s) without frontmatter` : '');
}

/**
 * Write `_index.tsv` into every indexed vault folder. It is rebuilt from the files
 * in the vault each time, not from the ledgers, so it also covers copies the export
 * left behind and can be run on its own at any time.
 */
export function runVaultIndex(ctx: JobContext, opts: { vaultDir?: string } = {}): VaultIndexResult {
  const vaultDir = opts.vaultDir ?? vaultSyncConfig.vaultDir;
  const folders: FolderIndex[] = [];
  ctx.log(`Building ${INDEX_FILE} for ${INDEX_SPECS.length} folder(s) in ${vaultDir}`);
  INDEX_SPECS.forEach((spec, i) => {
    const result = indexFolder(vaultDir, spec, true);
    if (result) {
      folders.push(result);
      ctx.log(`  [${i + 1}/${INDEX_SPECS.length}] ${describeIndex(result)}`, result.noFrontmatter ? 'warn' : 'info');
    } else {
      ctx.log(`  [${i + 1}/${INDEX_SPECS.length}] ${spec.folder}: no such folder in the vault, skipped`, 'warn');
    }
    ctx.progress(Math.round(((i + 1) / INDEX_SPECS.length) * 100), `${i + 1}/${INDEX_SPECS.length} folders`);
  });
  ctx.log(`Done: ${folders.length} index(es), ${folders.reduce((n, f) => n + f.rows, 0)} row(s) in total.`);
  return { folders };
}
