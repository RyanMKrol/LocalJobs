// Rebuild the profile file of any place that has a Gemini result but no file of
// its own. No Gemini call: the result is already saved in llm-enriched.json, and
// the file is written from that and the Places API data, exactly as the stage does.
//
// Why a place can be without one: the file name used to be the place's name
// alone, so of two places with the same name the second overwrote the first
// one's profile (13 places, found in December 2026). `profilePath` now gives each
// its own file; this puts back the ones that were lost before that.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getWorkItem, markWorkItem } from '../../db/store.js';
import { placesConfig } from './config.js';
import { loadPlacesMeta, profileOwner, writeMarkdown, type StoredProfile } from './stages/llm-enrich.js';
import type { EnrichedFile, EnrichedPlace } from './types.js';

const JOB_NAME = 'enrich-with-llm';

export interface RebuildResult {
  /** Places with a saved Gemini result. */
  checked: number;
  /** Those with no profile file of their own. */
  missing: Array<{ placeId: string; name: string }>;
  /** Files written (0 on a dry run). */
  rebuilt: number;
  /** Missing places that could not be rebuilt, and why. */
  skipped: Array<{ placeId: string; name: string; reason: string }>;
}

export function rebuildProfiles(opts: { apply: boolean; log?: (message: string) => void }): RebuildResult {
  const log = opts.log ?? (() => {});
  const result: RebuildResult = { checked: 0, missing: [], rebuilt: 0, skipped: [] };
  if (!existsSync(placesConfig.llmOut) || !existsSync(placesConfig.enrichedOut)) {
    log('No llm-enriched.json or enriched.json: nothing to rebuild from.');
    return result;
  }
  const store = JSON.parse(readFileSync(placesConfig.llmOut, 'utf8')) as Record<string, StoredProfile>;
  const enriched = (JSON.parse(readFileSync(placesConfig.enrichedOut, 'utf8')) as EnrichedFile).enriched;
  const byPlaceId = new Map<string, EnrichedPlace>();
  for (const e of Object.values(enriched)) if (e.status === 'success' && e.placeId) byPlaceId.set(e.placeId, e);
  const meta = loadPlacesMeta();

  // Which places have a file: read from the files themselves, not from the ledger,
  // whose rows for two namesakes both point at the one file that survived.
  const owners = new Set<string>();
  if (existsSync(placesConfig.markdownDir)) {
    for (const f of readdirSync(placesConfig.markdownDir)) {
      if (!f.endsWith('.md')) continue;
      const owner = profileOwner(join(placesConfig.markdownDir, f));
      if (owner) owners.add(owner);
    }
  }

  for (const entry of Object.values(store)) {
    result.checked++;
    if (owners.has(entry.placeId)) continue;
    result.missing.push({ placeId: entry.placeId, name: entry.name });
    const place = byPlaceId.get(entry.placeId);
    if (!place) {
      result.skipped.push({ placeId: entry.placeId, name: entry.name, reason: 'no Places API data for it in enriched.json' });
      log(`  cannot rebuild "${entry.name}" (${entry.placeId}): no Places API data for it in enriched.json`);
      continue;
    }
    if (!opts.apply) {
      log(`  would rebuild "${entry.name}" (${entry.placeId})`);
      continue;
    }
    const path = writeMarkdown(place, entry.name, entry.result, meta[place.cid]);
    owners.add(entry.placeId);
    result.rebuilt++;
    // Point the place's ledger row at its own file (it pointed at its namesake's).
    const row = getWorkItem(JOB_NAME, entry.placeId);
    if (row?.status === 'success') {
      const detail = row.detail ? JSON.parse(row.detail) as Record<string, unknown> : { name: entry.name };
      markWorkItem(JOB_NAME, entry.placeId, 'success', {
        attempts: row.attempts,
        rootKey: row.root_key ?? place.cid,
        parentKey: row.parent_key ?? entry.placeId,
        parentJob: 'places-enrich',
        workflowRunId: null,
        detail: { ...detail, markdown: path },
      });
    }
    log(`  rebuilt "${entry.name}" (${entry.placeId}) -> ${path}`);
  }
  return result;
}
