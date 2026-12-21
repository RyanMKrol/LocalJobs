/**
 * Build the vault's `_index.tsv` files by hand, against the vault as it is now.
 * It copies nothing and calls no source, so it needs neither the daemon nor its
 * database.
 *
 *   npx tsx src/workflows/vault-sync/index-cli.ts                 dry run: print what it would write
 *   npx tsx src/workflows/vault-sync/index-cli.ts --apply         write every index
 *   npx tsx src/workflows/vault-sync/index-cli.ts --apply --only Places,Plex/TV
 *   npx tsx src/workflows/vault-sync/index-cli.ts --apply --resume   carry on after a run that failed
 *
 * Each folder is one stage. An applied run records every stage's start, finish or
 * failure in data/index-journal.jsonl (append-only) and data/index.log, next to
 * this file. Nothing here touches the network, so nothing is retried.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveWorkflowDataDir } from '../../config.js';
import { vaultSyncConfig } from './config.js';
import { INDEX_SPECS } from './index-lib.js';
import { describeIndex, indexFolder } from './stages/build-index.js';

interface JournalEntry {
  t: string;
  run: string;
  event: 'run.start' | 'run.finish' | 'run.fail' | 'stage.start' | 'stage.finish' | 'stage.skip' | 'stage.fail';
  stage?: string;
  dur_ms?: number;
  detail?: string;
}

export interface CliOptions {
  apply: boolean;
  resume: boolean;
  /** Folder names; every folder when absent. */
  only?: string[];
  vaultDir: string;
  logDir: string;
  print: (line: string) => void;
}

/** The folders the last run finished, when that run did not get to the end. */
function finishedInLastRun(journalPath: string): Set<string> {
  if (!existsSync(journalPath)) return new Set();
  const entries = readFileSync(journalPath, 'utf8').split('\n').flatMap((line): JournalEntry[] => {
    // A kill can leave a cut-off last line. It is not worth failing the resume for.
    try { return line ? [JSON.parse(line) as JournalEntry] : []; } catch { return []; }
  });
  const run = entries.filter((e) => e.event === 'run.start').pop()?.run;
  const own = entries.filter((e) => e.run === run);
  if (own.some((e) => e.event === 'run.finish')) return new Set();
  return new Set(own.filter((e) => e.event === 'stage.finish' || e.event === 'stage.skip').map((e) => e.stage ?? ''));
}

/** Returns the process exit code. */
export function runIndexCli(o: CliOptions): number {
  const known = INDEX_SPECS.map((s) => s.folder);
  const unknown = (o.only ?? []).filter((f) => !known.includes(f));
  if (unknown.length) {
    o.print(`Unknown folder: ${unknown.join(', ')}. Choose from: ${known.join(', ')}`);
    return 2;
  }
  if (!existsSync(o.vaultDir)) {
    o.print(`There is no vault at ${o.vaultDir}`);
    return 1;
  }
  const specs = INDEX_SPECS.filter((s) => !o.only || o.only.includes(s.folder));

  if (!o.apply) {
    o.print(`Dry run against ${o.vaultDir}. Nothing is written; add --apply to write.`);
    for (const spec of specs) {
      const r = indexFolder(o.vaultDir, spec, false);
      o.print(r ? `  ${describeIndex(r)}` : `  ${spec.folder}: no such folder, would skip`);
    }
    return 0;
  }

  mkdirSync(o.logDir, { recursive: true });
  const journalPath = join(o.logDir, 'index-journal.jsonl');
  const logPath = join(o.logDir, 'index.log');
  const done = o.resume ? finishedInLastRun(journalPath) : new Set<string>();
  const run = `${new Date().toISOString()}-${process.pid}`;
  const record = (event: JournalEntry['event'], line: string, extra: Partial<JournalEntry> = {}): void => {
    const t = new Date().toISOString();
    appendFileSync(journalPath, `${JSON.stringify({ t, run, event, ...extra } satisfies JournalEntry)}\n`);
    appendFileSync(logPath, `${t} ${line}\n`);
    o.print(line);
  };

  const startedAt = Date.now();
  record('run.start', `Indexing ${specs.length} folder(s) in ${o.vaultDir}`);
  for (const spec of specs) {
    const stage = spec.folder;
    if (done.has(stage)) {
      record('stage.skip', `  ${stage}: finished in the last run, skipped`, { stage });
      continue;
    }
    const stageStart = Date.now();
    record('stage.start', `  ${stage}: started`, { stage });
    try {
      const r = indexFolder(o.vaultDir, spec, true);
      const dur_ms = Date.now() - stageStart;
      const detail = r ? describeIndex(r) : 'no such folder';
      if (r) record('stage.finish', `  ${detail} (${dur_ms} ms)`, { stage, dur_ms, detail });
      else record('stage.skip', `  ${stage}: ${detail}, skipped`, { stage, dur_ms, detail });
    } catch (err) {
      // Stop at the first failure, so the error reported is the one that started it.
      const detail = err instanceof Error ? err.message : String(err);
      record('stage.fail', `  ${stage}: FAILED, ${detail}`, { stage, dur_ms: Date.now() - stageStart, detail });
      record('run.fail', `Stopped at ${stage}. Run again with --apply --resume to carry on.`, { dur_ms: Date.now() - startedAt, detail });
      o.print(`Logs: ${logPath} and ${journalPath}`);
      return 1;
    }
  }
  record('run.finish', `Done in ${Date.now() - startedAt} ms`, { dur_ms: Date.now() - startedAt });
  o.print(`Logs: ${logPath} and ${journalPath}`);
  return 0;
}

function main(argv: string[]): number {
  const args = [...argv];
  const take = (flag: string): boolean => {
    const i = args.indexOf(flag);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  const apply = take('--apply');
  const resume = take('--resume');
  const at = args.indexOf('--only');
  const only = at >= 0 ? args.splice(at, 2)[1]?.split(',').map((f) => f.trim()).filter(Boolean) : undefined;
  if (args.length || (at >= 0 && !only?.length)) {
    console.log('Usage: index-cli.ts [--apply] [--resume] [--only Folder,Folder]');
    return 2;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return runIndexCli({
    apply,
    resume,
    only,
    vaultDir: vaultSyncConfig.vaultDir,
    logDir: resolveWorkflowDataDir(resolve(here, 'data')),
    print: (line) => console.log(line),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
