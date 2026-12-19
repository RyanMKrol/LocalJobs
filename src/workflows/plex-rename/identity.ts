/**
 * plex-rename identity checks: PURE computation, no IO.
 *
 * The naming engine (naming.ts) turns Plex's belief about a file into a name. This
 * module asks whether that belief is TRUE before the name is written, because a
 * wrong one is expensive: the new name hides the evidence. In 2026-08 to 12 the
 * workflow renamed every episode from Plex's titles and put the wrong title on
 * about 500 files. Two causes, and neither is visible in Plex's answer alone:
 *
 *  - Catalogues count double episodes differently. A file named S06E04-E05 (Niagara)
 *    is two episodes on TheTVDB and ONE 45-minute entry on TMDB, which is what the
 *    library numbers by. Plex reads the file as Niagara + the next episode, and every
 *    later episode of the season gets its neighbour's title.
 *  - A name Plex does not read as a range ("S02E12&E13") becomes one episode, and the
 *    second one disappears from Plex.
 *
 * Evidence, per file:
 *  - its ORIGINAL name (what it was called before this workflow ever touched it; the
 *    current name only repeats Plex's own belief once a file has been renamed)
 *  - its running time
 *  - TMDB's current episode list for the season (titles and running times)
 *
 * Doctrine: this module only ever adds reasons NOT to rename. It never proposes a
 * name or a number. When the evidence is silent (no title in the name, no running
 * times) the file is let through as before; when it CONTRADICTS Plex, the file is
 * held and the owner is told.
 */
import type { EpisodeRef, SkipReason } from './naming.js';

/** One entry of TMDB's episode list. */
export interface CatalogueEpisode {
  season: number;
  episode: number;
  title: string;
  /** Running time in minutes, when TMDB has one. */
  minutes?: number;
}

/** One physical episode file, with the evidence about what it really is. */
export interface IdentityFile {
  key: string;
  /** File name (no folder) the file had before plex-rename first renamed it. */
  evidenceName: string;
  /** The episodes Plex attaches to the file. */
  episodes: EpisodeRef[];
  /** Running time of the file. */
  minutes?: number;
}

export type HoldReason = Extract<
  SkipReason,
  'unmatched-episode' | 'wrong-episode' | 'episode-count' | 'season-on-hold' | 'plex-out-of-date' | 'catalogue-unavailable'
>;

/**
 * The holds plex-episode-check reports once a week. An unmatched episode usually matches
 * itself within days, and an unread catalogue is retried tomorrow, so those are only logged.
 */
export const HOLDS_TO_REPORT: ReadonlySet<string> = new Set<HoldReason>(['wrong-episode', 'episode-count', 'season-on-hold', 'plex-out-of-date']);

export interface Hold {
  reason: HoldReason;
  detail: string;
}

// ── Reading a release-style name ───────────────────────────────────────────────

/** Release tags: everything from the first one on is not part of the title. */
const RELEASE_TAGS =
  /[[(]?\b(2160p|1080[pi]|720p|576p|540p|480p|360p|4k|uhd|web[ .-]?dl|web[ .-]?rip|web|blu[ .-]?ray|bdrip|brrip|bd|dvd(rip)?|hdtv|pdtv|dsr|amzn|nf|dsnp|hmax|atvp|hulu|x26[45]|h[ .]?26[45]|hevc|xvid|divx|aac|ac3|ddp?\d|10bit|repack|proper|internal|multi|dual|ita|italian|uncensored|remastered|extended|unrated|complete|sdtv|hybrid|rerip|hdr(10)?|dv|custom|vostfr|turkish|hr ws|ws|\d+mb)\b.*/i;

/** "S01E02", "S01E02-E03", "S01E02-03", "S01E02E03", "S01E02&E03", "S05E21-S05E22". */
const EPISODE_TOKEN = /\bs(\d{1,2})[ .-]*e(?:p)?(\d{1,4})((?:(?:[ ._]?[-&+][ ._]?)?(?:s\d{1,2})?e\d{1,4}\b|-\d{2,4}\b(?!p))*)[ .\-–:]*(.*)/i;

const OTHER_TOKENS: RegExp[] = [
  /\b(\d{1,2})x(\d{2,3})((?:-\d{2,3})*)[ .\-–]*(.*)/i,
  /\b(?:(episode|session|e)[ .-]*)(\d{1,3})((?:[^\w .]\d{2})?)[ .\-–]+(.*)/i,
  /(^|- )(\d{2,3})() ?- (.*)/i,
];

export interface ParsedName {
  /** How many episodes the name itself claims, or null when it has no episode token we trust. */
  claimedEpisodes: number | null;
  /** The normalised episode title in the name, or '' when there is none. */
  title: string;
}

const NUMBER_WORDS: Record<string, string> = { i: '1', ii: '2', iii: '3', iv: '4', one: '1', two: '2', three: '3', four: '4', pt: 'part' };

/** Case, accents, punctuation and number words folded away, for comparing titles. */
export function normaliseTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/['’‘`]/g, '')
    .replace(/\./g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .map((w) => NUMBER_WORDS[w] ?? w)
    .join(' ');
}

/** Several titles as they appear in one multi-episode name, normalised. */
const joinTitles = (titles: string[]) => normaliseTitle(titles.join(' & '));

/** True for titles that fit any episode of that number ("Episode 3", "TBA"). */
export function isGenericTitle(title: string): boolean {
  return /^(episode|ep\.?|tba|#) ?#?(\d*|\d+\.\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/i.test(title.trim());
}

export function parseEvidenceName(fileName: string): ParsedName {
  const dot = fileName.lastIndexOf('.');
  const stem = (dot > 0 ? fileName.slice(0, dot) : fileName).replace(/_/g, ' ').replace(/^\[[^\]]*\]\s*/, '');

  let claimedEpisodes: number | null = null;
  let rest = '';
  const m = EPISODE_TOKEN.exec(stem);
  if (m) {
    const numbers = [Number(m[2]), ...[...m[3].matchAll(/(?:e|-)(\d{1,4})/gi)].map((x) => Number(x[1]))];
    const span = Math.max(...numbers) - Math.min(...numbers) + 1;
    // A "range" of a dozen episodes is a misread (a title that starts with a number), not a claim.
    claimedEpisodes = span >= 1 && span <= 8 ? span : null;
    rest = m[4];
  } else {
    for (const re of OTHER_TOKENS) {
      const o = re.exec(stem);
      if (!o) continue;
      const extra = [...o[3].matchAll(/\d{2,3}/g)].length;
      claimedEpisodes = 1 + extra;
      rest = o[4];
      break;
    }
  }
  const title = normaliseTitle(rest.replace(RELEASE_TAGS, '').replace(/\[[^\]]*\]/g, ''));
  const unusable = title.length < 3 || /^(episode|ep|part|chapter)? ?\d+$/.test(title);
  return { claimedEpisodes, title: unusable ? '' : title };
}

// ── Comparing titles ───────────────────────────────────────────────────────────

/** Ratcliff/Obershelp similarity, 0 to 1: twice the matched characters over the total. */
function sequenceRatio(a: string, b: string): number {
  if (a.length + b.length === 0) return 1;
  let matched = 0;
  const stack: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (stack.length > 0) {
    const [alo, ahi, blo, bhi] = stack.pop()!;
    let bestA = 0;
    let bestB = 0;
    let bestLen = 0;
    let previous = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const row = new Map<number, number>();
      for (let j = blo; j < bhi; j++) {
        if (a[i] !== b[j]) continue;
        const len = (previous.get(j - 1) ?? 0) + 1;
        row.set(j, len);
        if (len > bestLen) {
          bestLen = len;
          bestA = i - len + 1;
          bestB = j - len + 1;
        }
      }
      previous = row;
    }
    if (bestLen === 0) continue;
    matched += bestLen;
    stack.push([alo, bestA, blo, bestB], [bestA + bestLen, ahi, bestB + bestLen, bhi]);
  }
  return (2 * matched) / (a.length + b.length);
}

/** Similarity of two NORMALISED titles, 0 to 1. */
export function titleSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.replace(/ /g, '') === b.replace(/ /g, '')) return 1;
  const shorter = Math.min(a.length, b.length);
  const longer = Math.max(a.length, b.length);
  const contains = shorter >= 5 && shorter >= 0.4 * longer && (a.includes(b) || b.includes(a));
  if (contains) return 0.9;
  const wordsA = new Set(a.split(' '));
  const wordsB = new Set(b.split(' '));
  const [few, many] = wordsA.size <= wordsB.size ? [wordsA, wordsB] : [wordsB, wordsA];
  const subset = few.size >= 2 && [...few].every((w) => many.has(w));
  // The ratio can't beat 2*shorter/total, so skip the slow part when that already settles it.
  const ceiling = (2 * shorter) / (shorter + longer);
  const ratio = ceiling < 0.6 ? ceiling * 0.5 : sequenceRatio(a, b);
  return subset ? Math.max(ratio, 0.85) : ratio;
}

/** A title that is only a numeral ("VII", as Samurai Jack uses), already normalised. */
const isNumeral = (title: string) => /^([ivxl]+|\d+)$/.test(title);

/** Releases often expand a numeral title ("VII" becomes "VII Jack and the Three Blind Archers"): the numeral decides. */
function scoreAgainst(evidence: string, title: string, numeralShow: boolean): number {
  if (numeralShow && isNumeral(title)) return evidence === title || evidence.startsWith(`${title} `) ? 1 : 0;
  return titleSimilarity(evidence, title);
}

/** A file can hold two segments ("A & B"): agreeing with either half is agreement. */
function agreement(evidence: string, titles: string[], numeralShow: boolean): number {
  const halves = [evidence, ...evidence.split(' and ').filter((h) => h.length >= 5)];
  let best = 0;
  for (const t of titles) for (const h of halves) best = Math.max(best, scoreAgainst(h, t, numeralShow));
  return best;
}

// ── The checks ─────────────────────────────────────────────────────────────────

const label = (season: number, episode: number) => `s${String(season).padStart(2, '0')}e${String(episode).padStart(2, '0')}`;
const numbersOf = (f: IdentityFile) => f.episodes.map((e) => label(e.season, e.episode)).join('+');
const plexTitles = (f: IdentityFile) => f.episodes.map((e) => e.title ?? '?').join('" + "');
const round = (n: number) => Math.round(n);

/** A date-based show has no season/episode numbers to check. */
const isNumbered = (f: IdentityFile) => f.episodes.length > 0 && f.episodes.every((e) => e.season < 1900);

/**
 * Does TMDB's list describe this season the way Plex numbers it? A show can use
 * another order (Plex's per-show "Episode ordering"), and then TMDB's aired order
 * says nothing about its files. Judged from the titles Plex itself shows.
 */
export function catalogueDescribesSeason(plexEpisodes: EpisodeRef[], catalogue: CatalogueEpisode[]): boolean {
  const titles = new Map(catalogue.map((c) => [c.episode, c.title]));
  let compared = 0;
  let agreed = 0;
  for (const e of plexEpisodes) {
    const other = titles.get(e.episode);
    if (!e.title || !other || isGenericTitle(e.title) || isGenericTitle(other)) continue;
    compared++;
    if (titleSimilarity(normaliseTitle(e.title), normaliseTitle(other)) >= 0.75) agreed++;
  }
  return compared > 0 && agreed / compared >= 0.6;
}

interface Finding extends Hold {
  /** The problem says the season's NUMBERING is off, so its neighbours are suspect too. */
  seasonWide: boolean;
}

/** How well the title in the file's own name agrees with the titles Plex and TMDB give it, or null when either side has none. */
function ownTitleScore(file: IdentityFile, own: string[]): { title: string; real: string[]; score: number; numeralShow: boolean } | null {
  const { title } = parseEvidenceName(file.evidenceName);
  const real = own.filter((t) => !isGenericTitle(t));
  if (!title || real.length === 0) return null;
  const normalised = real.map(normaliseTitle);
  const numeralShow = normalised.every(isNumeral);
  return { title, real, score: agreement(title, normalised, numeralShow), numeralShow };
}

function checkTitle(file: IdentityFile, own: string[], others: Map<string, string>): Finding | null {
  const mine = ownTitleScore(file, own);
  if (!mine || mine.score >= 0.85) return null;
  const { title, score: ownScore, numeralShow } = mine;
  let best = 0;
  let where = '';
  for (const [other, at] of others) {
    const s = scoreAgainst(title, other, numeralShow);
    if (s > best) {
      best = s;
      where = at;
    }
  }
  if (best < 0.85 || best - ownScore < 0.15) return null;
  return {
    reason: 'wrong-episode',
    detail: `Plex calls it ${numbersOf(file)} "${plexTitles(file)}", but the file arrived as "${file.evidenceName}", which is the title of ${where}`,
    seasonWide: true,
  };
}

function checkCount(file: IdentityFile, catalogue: CatalogueEpisode[] | null, owned: ReadonlySet<number>): Finding | null {
  const attached = file.episodes.length;
  const { claimedEpisodes } = parseEvidenceName(file.evidenceName);
  const times = new Map((catalogue ?? []).filter((c) => c.minutes).map((c) => [c.episode, c.minutes!]));
  const own = file.episodes.map((e) => times.get(e.episode));
  const allTimed = own.length > 0 && own.every((t): t is number => t !== undefined);
  const total = allTimed ? (own as number[]).reduce((a, b) => a + b, 0) : undefined;
  const fits = file.minutes !== undefined && total !== undefined && file.minutes >= 0.75 * total && file.minutes <= 1.4 * total;

  // Plex attached two episodes, but the file is only as long as the first: TMDB counts this double once.
  if (attached > 1 && allTimed && file.minutes !== undefined && !fits && file.minutes < 0.75 * total! && file.minutes <= 1.35 * Math.max(...(own as number[]))) {
    return {
      reason: 'episode-count',
      detail: `Plex reads it as ${numbersOf(file)} (${round(total!)} minutes on TMDB), but the file is ${round(file.minutes)} minutes, as long as one of them. TMDB probably counts this double as one episode, so the rest of the season is numbered one too high`,
      seasonWide: true,
    };
  }

  // One number on a file that is long enough for the next episode too, and Plex has no file for that one.
  // Not for specials: their numbers have no order, and long ones next to short ones are normal.
  if (attached === 1 && file.episodes[0].season > 0 && allTimed && file.minutes !== undefined) {
    const first = file.episodes[0].episode;
    let sum = total!;
    let last = first;
    while (times.has(last + 1) && !owned.has(last + 1) && file.minutes - sum > 0.6 * times.get(last + 1)!) {
      last++;
      sum += times.get(last)!;
    }
    if (last > first && file.minutes >= 1.45 * total!) {
      const season = file.episodes[0].season;
      return {
        reason: 'episode-count',
        detail: `Plex reads it as ${numbersOf(file)} only (${round(total!)} minutes on TMDB), but the file is ${round(file.minutes)} minutes and Plex has nothing for ${label(season, last)}. It probably holds ${label(season, first)} to ${label(season, last)}`,
        seasonWide: false,
      };
    }
  }

  // The name claims a different number of episodes than Plex attached. The running time can settle it in Plex's favour.
  if (claimedEpisodes !== null && claimedEpisodes !== attached && !fits) {
    return {
      reason: 'episode-count',
      detail: `the file arrived as "${file.evidenceName}" (${claimedEpisodes} episode${claimedEpisodes === 1 ? '' : 's'}), but Plex attaches ${attached} (${numbersOf(file)}), and the running time does not settle it`,
      seasonWide: false,
    };
  }
  return null;
}

/**
 * Check one show. `files` must be ALL its files (not just the ones about to be
 * renamed): a neighbour that is already named can be the one that gives a shifted
 * season away. `catalogue` holds TMDB's list per season, or null for a season that
 * could not be checked against it.
 *
 * Returns the files that must not be renamed, with the reason.
 */
export function checkShowIdentity(files: IdentityFile[], catalogue: ReadonlyMap<number, CatalogueEpisode[] | null>): Map<string, Hold> {
  const holds = new Map<string, Hold>();
  const numbered = files.filter(isNumbered);

  const episodesBySeason = new Map<number, EpisodeRef[]>();
  for (const f of numbered) for (const e of f.episodes) episodesBySeason.set(e.season, [...(episodesBySeason.get(e.season) ?? []), e]);

  const trusted = new Map<number, CatalogueEpisode[]>();
  for (const [season, list] of catalogue) {
    if (list && list.length > 0 && catalogueDescribesSeason(episodesBySeason.get(season) ?? [], list)) trusted.set(season, list);
  }

  // Every title of the show, and where it belongs.
  const belongs: { title: string; season: number; episode: number }[] = [];
  for (const eps of episodesBySeason.values()) {
    for (const e of eps) if (e.matched !== false && e.title && !isGenericTitle(e.title)) belongs.push({ title: normaliseTitle(e.title), season: e.season, episode: e.episode });
  }
  for (const list of trusted.values()) {
    for (const c of list) if (c.title && !isGenericTitle(c.title)) belongs.push({ title: normaliseTitle(c.title), season: c.season, episode: c.episode });
  }

  const suspects: { file: IdentityFile; finding: Finding }[] = [];
  const confirmed: IdentityFile[] = [];
  for (const f of numbered) {
    if (f.episodes.some((e) => e.matched === false)) {
      holds.set(f.key, {
        reason: 'unmatched-episode',
        detail: `Plex has no match for ${numbersOf(f)} (it only knows the show), so there is no title to name it from`,
      });
      continue;
    }
    const season = f.episodes[0].season;
    const list = trusted.get(season) ?? null;
    const mine = new Set(f.episodes.map((e) => `${e.season}:${e.episode}`));
    const own = [
      ...f.episodes.map((e) => e.title ?? ''),
      ...(list ?? []).filter((c) => mine.has(`${c.season}:${c.episode}`)).map((c) => c.title),
    ].filter(Boolean);
    const others = new Map(belongs.filter((b) => !mine.has(`${b.season}:${b.episode}`)).map((b) => [b.title, label(b.season, b.episode)]));
    const owned = new Set((episodesBySeason.get(season) ?? []).map((e) => e.episode));

    const finding = checkTitle(f, own, others) ?? checkCount(f, list, owned);
    if (finding) {
      holds.set(f.key, { reason: finding.reason, detail: finding.detail });
      if (finding.seasonWide && season > 0) suspects.push({ file: f, finding });
      continue;
    }
    if ((ownTitleScore(f, own)?.score ?? 0) >= 0.85) confirmed.push(f);

    // The number is right, but Plex still shows an older title for it: the name would come out wrong,
    // or a name that is already exactly TMDB's would be overwritten with the older one.
    const plexOnly = ownTitleScore(f, f.episodes.map((e) => e.title ?? ''));
    const inName = parseEvidenceName(f.evidenceName).title;
    const onTmdb = f.episodes.map((e) => (list ?? []).find((c) => c.season === e.season && c.episode === e.episode)?.title ?? '');
    const nameIsTmdbs = inName !== '' && onTmdb.every((t) => t !== '') && joinTitles(onTmdb) === inName && joinTitles(f.episodes.map((e) => e.title ?? '')) !== inName;
    if (nameIsTmdbs || (plexOnly && plexOnly.score < 0.6 && (ownTitleScore(f, own)?.score ?? 0) >= 0.85)) {
      holds.set(f.key, {
        reason: 'plex-out-of-date',
        detail: `Plex calls ${numbersOf(f)} "${plexTitles(f)}", but TMDB's current title matches the file ("${f.evidenceName}"). Refreshing the show in Plex should fix it`,
      });
      continue;
    }

    // Plex has not picked the title up yet but TMDB has it: wait a day and the name will be complete.
    const waiting = f.episodes.filter((e) => !e.title || isGenericTitle(e.title));
    const known = (list ?? []).find((c) => waiting.some((e) => e.season === c.season && e.episode === c.episode) && c.title && !isGenericTitle(c.title));
    if (known) {
      holds.set(f.key, {
        reason: 'plex-out-of-date',
        detail: `Plex still calls it "${plexTitles(f)}", but TMDB already has the title "${known.title}". Refreshing the show in Plex should fix it`,
      });
    }
  }

  const suspectSeasons = new Map<number, string>();
  for (const { file, finding } of suspects) {
    const season = file.episodes[0].season;
    // A double that is too short only shifts the season if nothing after it is proven right.
    const last = Math.max(...file.episodes.map((e) => e.episode));
    if (finding.reason === 'episode-count' && confirmed.some((c) => c.episodes[0].season === season && c.episodes[0].episode > last)) continue;
    if (!suspectSeasons.has(season)) suspectSeasons.set(season, finding.detail);
  }

  // These mistakes come in runs: one shifted file means its neighbours can't be trusted either.
  for (const f of numbered) {
    const why = suspectSeasons.get(f.episodes[0].season);
    if (why && !holds.has(f.key)) holds.set(f.key, { reason: 'season-on-hold', detail: `another file in this season does not match Plex. ${why}` });
  }
  return holds;
}
