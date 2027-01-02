// Manual, NEVER-scheduled repair tool for plex-language-fix. That workflow evaluates each
// file once, ever, so a file it skipped by mistake stays skipped. This script looks once
// more at the files it skipped because it found no track in the title's language, with the
// code as it is now. It reopens the ones that would be changed today, and the ones Plex
// still has to read. The next nightly run then deals with them, with its usual backup and
// undo log. It never changes a track itself.
//
// A file whose track the workflow did find is never looked at, so a track picked by hand
// afterwards stays. A file skipped by mistake and then set by hand is only reopened when
// the track it plays is not the one the workflow would pick: read the list first.
//
// Defaults to a DRY RUN (prints the files, changes nothing). Pass --apply to reopen them.
// Run it from the main checkout: a worktree has its own, empty database.
//
// Usage:
//   npx tsx scripts/plex-language-relook.ts [--apply]
import { callService } from '../src/core/services.js';
import { plexGet } from '../src/core/plex-client.js';
import { getWorkItem, reopenWorkItem } from '../src/db/store.js';
import { evaluatePart } from '../src/workflows/plex-language-fix/lib.js';
import { ledgerSuccessRows } from '../src/workflows/plex-language-fix/stages/ledger.js';
import type { DiscoverDetail, EvaluateDetail, PlexMetadataItem, ResolveDetail } from '../src/workflows/plex-language-fix/types.js';

const EVALUATE = 'plex-language-evaluate';
/** Plex answers for about 40 titles in one call. */
const PER_CALL = 40;

export interface Relook {
  itemKey: string;
  name: string;
  /** The track it plays today. */
  now: string;
  /** The track it would get, or null when Plex has not read the file yet. */
  next: string | null;
}

/** Ask Plex for some titles. One that is gone is simply not in the answer. */
export type FetchItems = (ratingKeys: string[]) => Promise<PlexMetadataItem[]>;

export async function findFilesToRelook(fetchItems: FetchItems, say: (message: string) => void = () => {}): Promise<Relook[]> {
  const discovered = new Map(ledgerSuccessRows('plex-language-discover').map((r) => [r.itemKey, r.detail as DiscoverDetail]));
  const languages = new Map(ledgerSuccessRows('plex-language-resolve').map((r) => [r.itemKey, r.detail as ResolveDetail]));

  const byTitle = new Map<string, string[]>();
  for (const row of ledgerSuccessRows(EVALUATE)) {
    const detail = row.detail as EvaluateDetail;
    const file = discovered.get(row.itemKey);
    if (detail.status !== 'skip' || detail.proposedAudio || !file || !languages.has(row.itemKey)) continue;
    byTitle.set(file.itemRatingKey, [...(byTitle.get(file.itemRatingKey) ?? []), row.itemKey]);
  }

  const keys = [...byTitle.keys()];
  say(`${keys.length} title(s) or episode(s) were skipped because no track matched. Asking Plex about them.`);
  const found: Relook[] = [];
  for (let i = 0; i < keys.length; i += PER_CALL) {
    for (const item of await fetchItems(keys.slice(i, i + PER_CALL))) {
      for (const itemKey of byTitle.get(item.ratingKey) ?? []) {
        const file = discovered.get(itemKey)!;
        const part = (item.Media ?? []).flatMap((m) => m.Part ?? []).find((p) => p.id === file.partId);
        if (!part) continue;
        const entry = evaluatePart(item.ratingKey, file.name, file.seasonEpisode, part, languages.get(itemKey)!.candidateLanguages);
        if (!part.Stream?.length) found.push({ itemKey, name: file.name, now: entry.currentAudio.label, next: null });
        else if (entry.status === 'change') found.push({ itemKey, name: file.name, now: entry.currentAudio.label, next: entry.proposedAudio!.label });
      }
    }
    say(`  ${Math.min(i + PER_CALL, keys.length)}/${keys.length}`);
  }
  return found;
}

/** Forget that these files were evaluated. Returns how many rows went. */
export function reopen(files: Relook[]): number {
  return files.reduce((n, f) => n + reopenWorkItem(EVALUATE, f.itemKey), 0);
}

const fetchFromPlex: FetchItems = async (ratingKeys) => {
  const path = `/library/metadata/${ratingKeys.join(',')}`;
  try {
    const res = await callService('plex', () => plexGet<{ MediaContainer: { Metadata?: PlexMetadataItem[] } }>(path));
    return res.MediaContainer.Metadata ?? [];
  } catch (err) {
    // Plex answers 404 when none of the titles exist any more.
    if (err instanceof Error && err.message.startsWith('Plex HTTP 404')) return [];
    throw err;
  }
};

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(`── plex-language-relook (${apply ? 'APPLY' : 'DRY RUN, pass --apply to reopen these files'}) ──`);
  const found = (await findFilesToRelook(fetchFromPlex, console.log)).sort((a, b) => a.name.localeCompare(b.name));
  for (const f of found) {
    console.log(f.next === null ? `  ${f.name}: Plex has not read this file yet` : `  ${f.name}: ${f.now} → ${f.next}`);
  }
  if (!apply) {
    console.log(`\n${found.length} file(s) would be reopened. Nothing was changed.`);
    return;
  }
  const n = reopen(found);
  const left = found.filter((f) => getWorkItem(EVALUATE, f.itemKey)).length;
  console.log(`\n${n} file(s) reopened. The next run of plex-language-fix (02:00) deals with them.`);
  if (left > 0) {
    console.error(`✗ ${left} file(s) still have their old row.`);
    process.exitCode = 1;
  }
}

// Only run when invoked directly, not when imported by a test.
if (process.argv[1]?.endsWith('plex-language-relook.ts')) {
  main().catch((err) => {
    console.error(`✗ ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  });
}
