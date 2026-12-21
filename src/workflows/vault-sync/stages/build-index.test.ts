// The index stage and its hand-run command, against a temp vault. Throws on failure.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JobContext } from '../../../core/types.js';
import { runIndexCli } from '../index-cli.js';
import { runVaultIndex } from './build-index.js';

const vaultDir = mkdtempSync(join(tmpdir(), 'vault-index-'));
const logDir = join(vaultDir, 'logs');
const put = (rel: string, content: string): void => {
  mkdirSync(join(vaultDir, rel, '..'), { recursive: true });
  writeFileSync(join(vaultDir, rel), content);
};
const read = (rel: string): string => readFileSync(join(vaultDir, rel), 'utf8');

try {
  put('Plex/Movies/Arrival (2016).md', '---\ntitle: "Arrival"\nyear: 2016\ntmdb_id: 329865\n---\n');
  put('Plex/Movies/Heat (1995).md', '---\ntitle: "Heat"\nyear: 1995\ntmdb_id: 949\n---\n');
  put('Reviews/Movies/Arrival (2016).md', '---\ntitle: "Arrival"\nyear: 2016\nrating: 5\ndate: "2024-02-03"\ntmdb_id: 329865\n---\n');
  put('Places/Odd.md', '# No frontmatter here');
  put('Places/CLAUDE.md', '# Docs, not data');
  put('Diary/2026/Secret.md', '---\ntitle: "Secret"\n---\n');

  const lines: string[] = [];
  const cli = (o: { apply?: boolean; resume?: boolean; only?: string[] }): number =>
    runIndexCli({ apply: false, resume: false, vaultDir, logDir, print: (l) => lines.push(l), ...o });

  // A dry run writes nothing, not even a log.
  assert.equal(cli({}), 0);
  assert.ok(!existsSync(join(vaultDir, 'Places/_index.tsv')));
  assert.ok(!existsSync(logDir));

  const warnings: string[] = [];
  const ctx: JobContext = {
    log: (m, level) => { if (level === 'warn') warnings.push(m); }, progress() {}, selectedRoots: () => null, rootAllowed: () => true,
  };
  const { folders } = runVaultIndex(ctx, { vaultDir });
  assert.deepEqual(folders.map((f) => [f.folder, f.files, f.rows, f.action]), [
    ['Places', 1, 1, 'written'],
    ['Plex/Movies', 2, 2, 'written'],
    ['Reviews/Movies', 1, 1, 'written'],
  ]);
  assert.match(read('Plex/Movies/_index.tsv'), /^Plex\/Movies\/Arrival \(2016\)\.md\t.*\t5\t2024-02-03\t/m);
  assert.match(read('Reviews/Movies/_index.tsv'), /\t5\t2024-02-03\tArrival\t2016\tyes\t329865\n/);
  // A file without frontmatter keeps its row, and is reported.
  assert.match(read('Places/_index.tsv'), /^Places\/Odd\.md\t+$/m);
  assert.ok(warnings.some((w) => w.includes('without frontmatter')));
  assert.ok(warnings.some((w) => w.includes('Perfumes: no such folder')));
  assert.ok(!existsSync(join(vaultDir, 'Diary/_index.tsv')));
  assert.deepEqual(readdirSync(join(vaultDir, 'Plex/Movies')).filter((n) => n.endsWith('.tmp')), []);

  // Nothing changed: the file is left alone.
  const before = statSync(join(vaultDir, 'Places/_index.tsv')).mtimeMs;
  assert.ok(runVaultIndex(ctx, { vaultDir }).folders.every((f) => f.action === 'unchanged'));
  assert.equal(statSync(join(vaultDir, 'Places/_index.tsv')).mtimeMs, before);

  // A failing stage stops the run and is named; a resume skips what was finished.
  assert.equal(cli({ only: ['Nope'] }), 2);
  rmSync(join(vaultDir, 'Plex/Movies/_index.tsv'));
  mkdirSync(join(vaultDir, 'Plex/Movies/_index.tsv'));
  assert.equal(cli({ apply: true }), 1);
  rmSync(join(vaultDir, 'Plex/Movies/_index.tsv'), { recursive: true });
  assert.equal(cli({ apply: true, resume: true }), 0);
  const journal = readFileSync(join(logDir, 'index-journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(journal.some((e) => e.event === 'stage.fail' && e.stage === 'Plex/Movies' && e.detail));
  const last = journal.filter((e) => e.run === journal[journal.length - 1].run);
  assert.ok(last.some((e) => e.event === 'stage.skip' && e.stage === 'Places'));
  assert.ok(last.some((e) => e.event === 'stage.finish' && e.stage === 'Plex/Movies' && typeof e.dur_ms === 'number'));
  assert.equal(last[last.length - 1].event, 'run.finish');
  assert.ok(existsSync(join(logDir, 'index.log')));
} finally {
  rmSync(vaultDir, { recursive: true, force: true });
}

console.log('vault-sync build-index tests passed');
