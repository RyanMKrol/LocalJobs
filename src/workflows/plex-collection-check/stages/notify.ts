import { dirname } from 'node:path';
import { isWorkItemDone, markWorkItem } from '../../../db/store.js';
import type { AnnouncingContext } from '../../../engine/index.js';
import { ensureDirs, writeFileAtomic } from '../../../engine/fsjson.js';
import type { CollectionDigest } from '../contracts.js';
import type { Suggestion, SuggestionsFile } from '../types.js';

/** The ledger: which film and collection pairs the owner has been told about. */
export const NOTIFY_JOB = 'plex-collections-notify';

export const suggestionKey = (s: Pick<Suggestion, 'collectionKey' | 'tmdbId'>): string => `${s.collectionKey}::${s.tmdbId}`;
export const ruleKey = (name: string): string => `rule::${name}`;

const named = (s: Pick<Suggestion, 'title' | 'year'>) => `${s.title}${s.year ? ` (${s.year})` : ''}`;

function byCollection(suggestions: Suggestion[]): Map<string, Suggestion[]> {
  const out = new Map<string, Suggestion[]>();
  for (const s of suggestions) out.set(s.collection, [...(out.get(s.collection) ?? []), s]);
  return out;
}

/** The message: one line per collection, naming the films. */
export function buildMessage(fresh: Suggestion[], staleRules: string[]): { title: string; body: string } {
  const n = fresh.length;
  const lines = [...byCollection(fresh)].map(([name, films]) => `${name}: ${films.map(named).join(', ')}`);
  for (const name of staleRules) lines.push(`No collection is called "${name}" any more, so its rule in plex-collection-check does nothing`);
  return {
    title: n > 0 ? `${n} film${n === 1 ? '' : 's'} may belong in your collections` : 'A collection rule needs updating',
    body: lines.join('\n'),
  };
}

export function buildReport(file: SuggestionsFile, isNew: (s: Suggestion) => boolean): string {
  const lines = [
    '---', `generatedAt: ${file.generatedAt}`, `collectionsChecked: ${file.collectionsChecked}`, `suggestions: ${file.suggestions.length}`, '---', '',
    '# Films that may belong in a collection', '',
  ];
  if (file.suggestions.length === 0) lines.push(`All ${file.collectionsChecked} collections checked are up to date.`, '');
  for (const [name, films] of byCollection(file.suggestions)) {
    lines.push(`## ${name}`, '', ...films.map((s) => `- ${named(s)}: ${s.reason}${isNew(s) ? ' (new)' : ''}`), '');
  }
  if (file.unmatchedRules.length > 0) lines.push('## Rules with no collection', '', ...file.unmatchedRules.map((r) => `- ${r}`), '');
  if (file.filmsWithoutTmdb.length > 0) lines.push('## Films TMDB could not identify', '', ...file.filmsWithoutTmdb.map((t) => `- ${t}`), '');
  return lines.join('\n');
}

/** Write the report, then announce what is new, once each. */
export function runNotify(ctx: AnnouncingContext, file: SuggestionsFile, reportPath: string): CollectionDigest {
  const fresh = file.suggestions.filter((s) => !isWorkItemDone(NOTIFY_JOB, suggestionKey(s), 1));
  const freshRules = file.unmatchedRules.filter((r) => !isWorkItemDone(NOTIFY_JOB, ruleKey(r), 1));
  const freshKeys = new Set(fresh.map(suggestionKey));
  ensureDirs(dirname(reportPath));
  writeFileAtomic(reportPath, buildReport(file, (s) => freshKeys.has(suggestionKey(s))));
  ctx.log(`${file.suggestions.length} suggestion(s): ${fresh.length} new, ${file.suggestions.length - fresh.length} announced before`);

  if (fresh.length + freshRules.length > 0) {
    // Saved together with the ledger rows, so nothing is marked as told without being told.
    ctx.announce({ ...buildMessage(fresh, freshRules), tags: 'card_index_dividers' }, () => {
      for (const s of fresh) {
        markWorkItem(NOTIFY_JOB, suggestionKey(s), 'success', {
          detail: { name: `${s.collection}: ${named(s)}`, reason: s.reason, collection: s.collection, title: s.title, year: s.year, markdown: reportPath },
        });
      }
      for (const r of freshRules) markWorkItem(NOTIFY_JOB, ruleKey(r), 'success', { detail: { name: `No collection called ${r}`, reason: 'renamed or deleted in Plex', markdown: reportPath } });
    });
  } else {
    ctx.log('Nothing new to announce');
  }
  ctx.progress(100, `${fresh.length} new`);
  return { announced: fresh.length, alreadyAnnounced: file.suggestions.length - fresh.length, titles: fresh.map((s) => `${s.collection}: ${named(s)}`) };
}
