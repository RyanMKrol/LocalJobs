import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { evaluatePart, fetchAllLeaves, fetchItemDetail, fetchSectionItems, fetchSections } from './lib.js';
import { successRows } from '../../engine/index.js';
import { languageDecisions } from './contracts.js';
import { markWorkItem } from '../../db/store.js';
import { registerService } from '../../core/services.js';
import type { EvaluateDetail } from './types.js';
import type { PlexPart, PlexStream } from './types.js';

test('evaluatePart resolves a genuine channel-count tie to change/skip, never a 3rd status', () => {
  const part: PlexPart = {
    id: 1,
    file: '/movies/example/example.mkv',
    Stream: [
      { id: 10, streamType: 2, index: 0, languageTag: 'ja', channels: 6, codec: 'dca', title: 'DTS-HD MA 5.1', selected: false, default: false },
      { id: 11, streamType: 2, index: 1, languageTag: 'ja', channels: 6, codec: 'dca', title: 'DTS-HD MA 5.1', selected: false, default: false },
    ],
  };

  const entry = evaluatePart('123', 'Example Movie', undefined, part, ['ja']);

  // Only the 2 real statuses may ever be produced — 'already-correct'/'no-match' collapsed (T453).
  assert.ok(entry.status === 'change' || entry.status === 'skip');
  // The tie resolves deterministically to the lowest-index candidate.
  assert.equal(entry.proposedAudio?.streamId, 10);
});

test('evaluatePart still resolves a tie deterministically when the two candidates have different labels', () => {
  const part: PlexPart = {
    id: 2,
    Stream: [
      { id: 21, streamType: 2, index: 0, languageTag: 'ko', channels: 2, codec: 'ac3', title: 'Korean Stereo' },
      { id: 22, streamType: 2, index: 1, languageTag: 'ko', channels: 2, codec: 'ac3', title: 'Korean 2.0 Alt' },
    ],
  };

  const entry = evaluatePart('456', 'Example Show', 'S01E01', part, ['ko']);

  assert.ok(entry.status === 'change' || entry.status === 'skip');
  assert.equal(entry.proposedAudio?.streamId, 21);
});

test('evaluatePart reports skip (no-match) when no track exists in any candidate language', () => {
  const part: PlexPart = {
    id: 3,
    Stream: [{ id: 31, streamType: 2, index: 0, languageTag: 'en', channels: 2, codec: 'ac3' }],
  };

  const entry = evaluatePart('789', 'Example Movie 2', undefined, part, ['fr']);

  assert.equal(entry.status, 'skip');
  assert.equal(entry.proposedAudio, undefined);
  assert.match(entry.note ?? '', /no audio track found/);
});

test('evaluatePart reports skip when the current selection already matches (no change needed)', () => {
  const part: PlexPart = {
    id: 4,
    Stream: [{ id: 41, streamType: 2, index: 0, languageTag: 'en', channels: 2, codec: 'ac3', selected: true }],
  };

  const entry = evaluatePart('999', 'Example Movie 3', undefined, part, ['en']);

  assert.equal(entry.status, 'skip');
  assert.equal(entry.proposedAudio?.streamId, 41);
});

// ── Region tags: Plex may tag a track "en-US" where TMDB says "en" ──
// The real audio tracks of the Jurassic Park file that was switched to Spanish on 21 December 2026.
const JURASSIC_PARK_AUDIO: PlexStream[] = [
  { id: 661855, streamType: 2, index: 1, languageTag: 'en-US', channels: 8, codec: 'truehd', title: 'BTM TrueHD Atmos 7.1', selected: true },
  { id: 661856, streamType: 2, index: 2, languageTag: 'en-US', channels: 8, codec: 'dca', title: 'BTM DTS-HD Master 7.1' },
  { id: 661858, streamType: 2, index: 4, languageTag: 'en-US', channels: 6, codec: 'ac3', title: 'BTM DD 5.1' },
  { id: 661859, streamType: 2, index: 5, languageTag: 'es', channels: 6, codec: 'ac3', title: 'BTM DD 5.1' },
];

test('evaluatePart keeps the English audio of an English film whose tracks are tagged en-US', () => {
  const entry = evaluatePart('56677', 'Jurassic Park I', undefined, { id: 128700, Stream: JURASSIC_PARK_AUDIO }, ['en', 'es']);

  assert.equal(entry.resolvedLanguage, 'en');
  assert.equal(entry.proposedAudio?.streamId, 661855);
  assert.equal(entry.status, 'skip');
  assert.equal(entry.proposedSubtitle, undefined);
});

test('evaluatePart matches a region tag in any language, whatever its case', () => {
  const part: PlexPart = {
    id: 5,
    Stream: [
      { id: 51, streamType: 2, index: 0, languageTag: 'en', channels: 6, codec: 'ac3', selected: true },
      { id: 52, streamType: 2, index: 1, languageTag: 'pt-br', channels: 6, codec: 'ac3' },
    ],
  };

  const entry = evaluatePart('1', 'A Brazilian Film', undefined, part, ['pt', 'en']);

  assert.equal(entry.proposedAudio?.streamId, 52);
});

test('evaluatePart prefers an exact tag over a region tag, but never a commentary for it', () => {
  const spanish: PlexPart = {
    id: 6,
    Stream: [
      { id: 61, streamType: 2, index: 0, languageTag: 'es-419', channels: 8, codec: 'eac3' },
      { id: 62, streamType: 2, index: 1, languageTag: 'es', channels: 6, codec: 'ac3' },
    ],
  };
  assert.equal(evaluatePart('2', 'A Spanish Film', undefined, spanish, ['es']).proposedAudio?.streamId, 62);

  const commentary: PlexPart = {
    id: 7,
    Stream: [
      { id: 71, streamType: 2, index: 0, languageTag: 'en', channels: 2, codec: 'ac3', title: 'Commentary by the director' },
      { id: 72, streamType: 2, index: 1, languageTag: 'en-GB', channels: 6, codec: 'ac3' },
    ],
  };
  assert.equal(evaluatePart('3', 'A British Film', undefined, commentary, ['en']).proposedAudio?.streamId, 72);
});

test('evaluatePart finds English subtitles tagged en-US for a foreign film', () => {
  const part: PlexPart = {
    id: 8,
    Stream: [
      { id: 81, streamType: 2, index: 0, languageTag: 'ja', channels: 6, codec: 'ac3' },
      { id: 82, streamType: 3, index: 1, languageTag: 'en-US', codec: 'srt', title: 'English' },
      { id: 83, streamType: 3, index: 2, languageTag: 'fr', codec: 'srt', title: 'French' },
    ],
  };

  const entry = evaluatePart('4', 'A Japanese Film', undefined, part, ['ja']);

  assert.equal(entry.proposedSubtitle?.streamId, 82);
});

test('evaluatePart does not treat a different language that starts with the same letters as a match', () => {
  const part: PlexPart = { id: 9, Stream: [{ id: 91, streamType: 2, index: 0, languageTag: 'enm', channels: 2, codec: 'ac3' }] };

  assert.equal(evaluatePart('5', 'A Film', undefined, part, ['en']).proposedAudio, undefined);
});

test('the decisions check passes on an empty ledger', async () => {
  // Nothing has been recorded for this job name in this run, so the gate has
  // no "change" rows to violate — must not fail on the empty case.
  const result = languageDecisions.check(successRows('plex-language-evaluate'));
  assert.equal(result.ok, true);
});

test('the decisions check passes when every row is a valid "change" or "skip"', async () => {
  const validChange: EvaluateDetail = {
    name: 'Valid Change Movie',
    status: 'change',
    currentAudio: { streamId: 1, label: 'English', isExplicit: true },
    currentSubtitle: { streamId: null, label: 'None', isExplicit: false },
    proposedAudio: { streamId: 2, label: 'Japanese', isExplicit: false },
  };
  const skipRow: EvaluateDetail = {
    name: 'Skip Movie',
    status: 'skip',
    currentAudio: { streamId: 3, label: 'English', isExplicit: true },
    currentSubtitle: { streamId: null, label: 'None', isExplicit: false },
  };

  markWorkItem('plex-language-evaluate', `T574-valid-change-${randomUUID()}`, 'success', { detail: validChange });
  markWorkItem('plex-language-evaluate', `T574-skip-${randomUUID()}`, 'success', { detail: skipRow });

  const result = languageDecisions.check(successRows('plex-language-evaluate'));
  assert.equal(result.ok, true);
});

test('the decisions check fails and names the offending itemKey when a "change" row is missing a numeric proposedAudio.streamId', async () => {
  const badKey = `T574-bad-streamid-${randomUUID()}`;
  const malformed: EvaluateDetail = {
    name: 'Malformed Movie (no streamId)',
    status: 'change',
    currentAudio: { streamId: 1, label: 'English', isExplicit: true },
    currentSubtitle: { streamId: null, label: 'None', isExplicit: false },
    // proposedAudio deliberately omitted — mirrors apply.ts's runtime skip condition.
  };
  markWorkItem('plex-language-evaluate', badKey, 'success', { detail: malformed });

  const result = languageDecisions.check(successRows('plex-language-evaluate'));
  assert.equal(result.ok, false);
  assert.ok(result.violations?.some((v: string) => v.includes(badKey)));
  assert.ok(result.checks?.some((c) => !c.ok && c.actual?.includes(badKey)));
});

test('the decisions check fails and names the offending itemKey when a "change" row has a null currentAudio', async () => {
  const badKey = `T574-bad-currentaudio-${randomUUID()}`;
  const malformed = {
    name: 'Malformed Movie (no currentAudio)',
    status: 'change',
    currentAudio: null,
    proposedAudio: { streamId: 5, label: 'Japanese', isExplicit: false },
  } as unknown as EvaluateDetail;
  markWorkItem('plex-language-evaluate', badKey, 'success', { detail: malformed });

  const result = languageDecisions.check(successRows('plex-language-evaluate'));
  assert.equal(result.ok, false);
  assert.ok(result.violations?.some((v: string) => v.includes(badKey)));
});

// ── T477: Plex reads pass a cacheKey and reuse the 3-hour service_cache ──
registerService({ name: 'plex', category: 'api' });

function fakePlexFetch(): { fn: <T>(path: string) => Promise<T>; callsByPath: Map<string, number> } {
  const callsByPath = new Map<string, number>();
  const fn = async <T,>(path: string): Promise<T> => {
    callsByPath.set(path, (callsByPath.get(path) ?? 0) + 1);
    return { MediaContainer: { Directory: [], Metadata: [] } } as T;
  };
  return { fn, callsByPath };
}

test('fetchSections dedups a second call sharing a cacheKey within the TTL', async () => {
  const { fn, callsByPath } = fakePlexFetch();
  await fetchSections(fn);
  await fetchSections(fn);
  assert.equal(callsByPath.size, 1);
  assert.equal(callsByPath.get('/library/sections'), 1, 'the underlying Plex GET was invoked only once across two calls');
});

test('fetchSectionItems dedups a second call sharing a cacheKey within the TTL', async () => {
  const { fn, callsByPath } = fakePlexFetch();
  await fetchSectionItems('5', 'show', fn);
  await fetchSectionItems('5', 'show', fn);
  assert.equal(callsByPath.size, 1);
  for (const count of callsByPath.values()) {
    assert.equal(count, 1, 'the underlying Plex GET was invoked only once across two calls');
  }
});

test('fetchItemDetail dedups a second call sharing a cacheKey within the TTL', async () => {
  const { fn, callsByPath } = fakePlexFetch();
  await fetchItemDetail('rk-1', fn);
  await fetchItemDetail('rk-1', fn);
  assert.equal(callsByPath.size, 1);
  for (const count of callsByPath.values()) {
    assert.equal(count, 1, 'the underlying Plex GET was invoked only once across two calls');
  }
});

test('fetchAllLeaves dedups a second call sharing a cacheKey within the TTL', async () => {
  const { fn, callsByPath } = fakePlexFetch();
  await fetchAllLeaves('show-1', fn);
  await fetchAllLeaves('show-1', fn);
  assert.equal(callsByPath.size, 1);
  for (const count of callsByPath.values()) {
    assert.equal(count, 1, 'the underlying Plex GET was invoked only once across two calls');
  }
});

// TMDB has its own code for Cantonese, "cn". Files and Plex say "zh" (or, rarely, "yue").
test('evaluatePart finds the Cantonese track of a film TMDB calls "cn"', () => {
  // Police Story 2, as Plex lists it.
  const part: PlexPart = {
    id: 80120,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'fr', channels: 6, codec: 'ac3', title: 'French', default: true, selected: true },
      { id: 2, streamType: 2, index: 2, languageTag: 'zh', channels: 2, codec: 'ac3', title: 'Cantonese' },
    ],
  };
  const entry = evaluatePart('45796', 'Police Story 2', undefined, part, ['cn']);
  assert.equal(entry.status, 'change');
  assert.equal(entry.proposedAudio?.streamId, 2);
});

test('evaluatePart picks the Cantonese track over a Mandarin one that is also tagged zh', () => {
  const part: PlexPart = {
    id: 1,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'zh', channels: 6, codec: 'dca', title: 'Mandarin DTS 5.1' },
      { id: 2, streamType: 2, index: 2, languageTag: 'zh', channels: 2, codec: 'aac', title: 'Cantonese Mono' },
    ],
  };
  assert.equal(evaluatePart('1', 'A Hong Kong film', undefined, part, ['cn']).proposedAudio?.streamId, 2);
});

test('evaluatePart prefers a track tagged yue to one tagged zh for a Cantonese film', () => {
  const part: PlexPart = {
    id: 1,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'zh', channels: 6, codec: 'dca' },
      { id: 2, streamType: 2, index: 2, languageTag: 'yue', channels: 2, codec: 'aac' },
    ],
  };
  assert.equal(evaluatePart('1', 'A Hong Kong film', undefined, part, ['cn']).proposedAudio?.streamId, 2);
});

test('evaluatePart still takes the only Chinese track of a Cantonese film, even when it is called Mandarin', () => {
  const part: PlexPart = { id: 1, Stream: [{ id: 1, streamType: 2, index: 1, languageTag: 'zh', title: 'Mandarin' }] };
  assert.equal(evaluatePart('1', 'A Hong Kong film', undefined, part, ['cn']).proposedAudio?.streamId, 1);
});

test('evaluatePart never picks a commentary: it goes on to the next language', () => {
  // Jiro Dreams of Sushi. TMDB calls it English, and its only English track is the commentary.
  const part: PlexPart = {
    id: 113372,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'ja', channels: 6, codec: 'ac3' },
      { id: 2, streamType: 2, index: 2, languageTag: 'en', channels: 2, codec: 'aac', title: 'Commentary', selected: true },
    ],
  };
  const entry = evaluatePart('61036', 'Jiro Dreams of Sushi', undefined, part, ['en', 'ja']);
  assert.equal(entry.status, 'change');
  assert.equal(entry.proposedAudio?.streamId, 1);
});

test('evaluatePart leaves a file alone when a commentary is the only track in the language', () => {
  // Past Lives: the film itself is labelled "multiple languages".
  const part: PlexPart = {
    id: 1,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'mul', title: 'English, Korean', selected: true },
      { id: 2, streamType: 2, index: 2, languageTag: 'en', title: 'Commentary with writer-director Celine Song' },
    ],
  };
  const entry = evaluatePart('28429', 'Past Lives', undefined, part, ['en', 'ko']);
  assert.equal(entry.status, 'skip');
  assert.equal(entry.proposedAudio, undefined);
});

test('evaluatePart still takes a track called narration when it is the only one in the language', () => {
  const part: PlexPart = {
    id: 1,
    Stream: [
      { id: 1, streamType: 2, index: 1, languageTag: 'fr' },
      { id: 2, streamType: 2, index: 2, languageTag: 'en', title: 'English narration' },
    ],
  };
  assert.equal(evaluatePart('1', 'A documentary', undefined, part, ['en', 'fr']).proposedAudio?.streamId, 2);
});
