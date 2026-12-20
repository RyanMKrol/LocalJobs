// The results of the two paid calls this workflow makes (Google Places details
// and the Gemini profile), kept one file per place OUTSIDE data/out.
//
// Why: "Clear output data" on the dashboard empties data/out and the ledger, and
// the runs that follow then see every place as new. That once sent about 660
// places through Gemini a second time (3 August 2026). A place is paid for once.
// So each stage saves what it paid for here as soon as it has it, and looks here
// before it pays again. Nothing in the framework reads or deletes this folder.
//
// To make a stage really pay again for a place (to refresh stale Google data,
// say), delete that place's file here by hand. That is the only way.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonFile } from '../../engine/fsjson.js';
import { placesConfig } from './config.js';

export type KeptKind = 'google-places' | 'gemini';

/** A Google Places details response, as kept. */
export interface KeptPlaceDetails {
  placeId: string;
  cid: string;
  data: Record<string, unknown>;
  /** When the paid call was made. */
  at: string;
}

/** A Gemini profile, as kept. `result` is the stage's parsed verdict. */
export interface KeptProfile<R = unknown> {
  placeId: string;
  cid: string;
  name: string;
  result: R;
  /** The prompt version it was written with: a result from another version is not reused. */
  promptVersion: string;
  /** When the paid call was made. */
  at: string;
}

function fileFor(kind: KeptKind, placeId: string): string {
  return join(placesConfig.keepDir, kind, `${encodeURIComponent(placeId)}.json`);
}

/** The kept result for a place, or null when there is none (or it cannot be read). */
export function readKept<T>(kind: KeptKind, placeId: string): T | null {
  const file = fileFor(kind, placeId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null; // a damaged file is the same as no file: the stage pays again and rewrites it
  }
}

export function hasKept(kind: KeptKind, placeId: string): boolean {
  return existsSync(fileFor(kind, placeId));
}

/** Save a result, atomically. Called straight after the paid call returns. */
export function writeKept(kind: KeptKind, placeId: string, value: unknown): void {
  const file = fileFor(kind, placeId);
  mkdirSync(dirname(file), { recursive: true });
  writeJsonFile(file, value);
}

/** The place ids that have a kept result of this kind. */
export function keptIds(kind: KeptKind): Set<string> {
  const dir = join(placesConfig.keepDir, kind);
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => decodeURIComponent(f.slice(0, -5))));
}
