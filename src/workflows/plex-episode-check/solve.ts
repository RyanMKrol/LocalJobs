/**
 * Work out the right episode numbers for one season: PURE computation, no IO.
 *
 * plex-rename's identity check (identity.ts) says "this season's numbers are wrong" and
 * stops there. This module answers "then what are they?", and only when the evidence is
 * complete: EVERY file in the season has a title that matches TMDB, a length that agrees
 * with it, and a number no other file wants. One doubtful file and the whole season is
 * left for a person, because a half-corrected season is worse than a wrong one.
 */
import {
  catalogueDescribesSeason,
  checkShowIdentity,
  isGenericTitle,
  normaliseTitle,
  parseEvidenceName,
  titleSimilarity,
  type CatalogueEpisode,
  type IdentityFile,
} from '../plex-rename/identity.js';

export type Solution = { ok: true; assigned: Map<string, CatalogueEpisode[]> } | { ok: false; problems: string[] };

/** A title this close is the same title. */
const SAME_TITLE = 0.85;
/** A different episode scoring within this much makes the answer a guess. */
const CLEAR_LEAD = 0.1;
/** The longest run of TMDB entries one file can hold. */
const MAX_PARTS = 4;

const label = (c: CatalogueEpisode) => `e${String(c.episode).padStart(2, '0')}`;
const minutesOf = (eps: CatalogueEpisode[]) => (eps.every((e) => e.minutes) ? eps.reduce((sum, e) => sum + e.minutes!, 0) : undefined);

interface Option {
  episodes: CatalogueEpisode[];
  score: number;
  /** How far the file's length is from TMDB's, as a share of TMDB's. */
  off: number;
}

/** Every single entry, and every run of up to four consecutive ones, with its joined title. */
function allOptions(catalogue: CatalogueEpisode[]): { episodes: CatalogueEpisode[]; title: string }[] {
  const named = catalogue.filter((c) => c.title && !isGenericTitle(c.title)).sort((a, b) => a.episode - b.episode);
  const out: { episodes: CatalogueEpisode[]; title: string }[] = [];
  for (let i = 0; i < named.length; i++) {
    for (let n = 1; n <= MAX_PARTS && i + n <= named.length; n++) {
      const run = named.slice(i, i + n);
      if (run[n - 1].episode !== run[0].episode + n - 1) break;
      out.push({ episodes: run, title: normaliseTitle(run.map((c) => c.title).join(' & ')) });
    }
  }
  return out;
}

/**
 * Does the file's own name back up every episode in this run? "Niagara" does for "Niagara (1)" and
 * "Niagara (2)", and "Pumped and Dummy Dummy" does for those two. "Horn Envy" on a file long enough
 * for two cartoons does not say which the other one is, however well a neighbour would fit.
 */
function nameCovers(title: string, episodes: CatalogueEpisode[]): boolean {
  if (episodes.length === 1) return true;
  const pieces = [title, ...title.split(' and ')];
  return episodes.every((c) => {
    const part = normaliseTitle(c.title).replace(/ (part )?\d+$/, '');
    return (part.length >= 3 && ` ${title} `.includes(` ${part} `)) || pieces.some((p) => p.length >= 3 && titleSimilarity(p, part) >= SAME_TITLE);
  });
}

/**
 * `files` must be every file Plex has in the season, `catalogue` TMDB's list for it.
 * The answer is checked with the same identity check that raised the alarm: if that
 * would still object to the corrected season, it is not an answer.
 */
export function solveSeason(files: IdentityFile[], catalogue: CatalogueEpisode[]): Solution {
  const problems: string[] = [];
  const name = (f: IdentityFile) => `"${f.evidenceName}"`;
  if (catalogue.length === 0) return { ok: false, problems: ['TMDB has no list for this season'] };
  if (!catalogueDescribesSeason(files.flatMap((f) => f.episodes), catalogue)) return { ok: false, problems: ["Plex numbers this season in another order than TMDB's usual one"] };

  const options = allOptions(catalogue);
  const assigned = new Map<string, CatalogueEpisode[]>();
  const taken = new Map<number, IdentityFile>();
  for (const f of files) {
    const { title } = parseEvidenceName(f.evidenceName);
    if (!title) {
      problems.push(`${name(f)} has no title in its name`);
      continue;
    }
    if (!f.minutes) {
      problems.push(`${name(f)} has no running time in Plex`);
      continue;
    }
    const alike = options.map((o) => ({ ...o, score: titleSimilarity(title, o.title) })).filter((o) => o.score >= SAME_TITLE && nameCovers(title, o.episodes));
    if (alike.length === 0) {
      problems.push(`${name(f)}: TMDB has no episode with that title in this season`);
      continue;
    }
    const fits: Option[] = alike.flatMap((o) => {
      const minutes = minutesOf(o.episodes);
      if (!minutes) return [];
      const ratio = f.minutes! / minutes;
      return ratio >= 0.75 && ratio <= 1.4 ? [{ episodes: o.episodes, score: o.score, off: Math.abs(ratio - 1) }] : [];
    });
    if (fits.length === 0) {
      const c = alike.sort((a, b) => b.score - a.score)[0];
      problems.push(`${name(f)} is ${Math.round(f.minutes)} minutes, and TMDB says ${minutesOf(c.episodes) ?? 'nothing'} for ${c.episodes.map(label).join('+')}`);
      continue;
    }
    const top = Math.max(...fits.map((o) => o.score));
    const near = fits.filter((o) => top - o.score < CLEAR_LEAD).sort((a, b) => a.off - b.off);
    const best = near[0];
    // Three short cartoons in a file as long as two: the name fits all three better, the length says two. They disagree.
    const better = alike.find((o) => o.score > best.score + 0.05 && !fits.some((x) => x.episodes === o.episodes));
    if (better) {
      problems.push(`${name(f)} reads like ${better.episodes.map(label).join('+')}, but is only as long as ${best.episodes.map(label).join('+')}`);
      continue;
    }
    const overlaps = (o: Option) => o.episodes.some((c) => best.episodes.some((b) => b.episode === c.episode));
    const rival = near.find((o) => !overlaps(o));
    if (rival) {
      problems.push(`${name(f)} could be ${best.episodes.map(label).join('+')} or ${rival.episodes.map(label).join('+')}`);
      continue;
    }
    for (const c of best.episodes) {
      const other = taken.get(c.episode);
      if (other) problems.push(`${name(other)} and ${name(f)} both look like ${label(c)}`);
      taken.set(c.episode, f);
    }
    assigned.set(f.key, best.episodes);
  }
  if (problems.length > 0) return { ok: false, problems };

  // A double may only be cut down to one number when its length really is that one episode's. Otherwise
  // the other half would disappear from Plex. (A number can end up empty for a good reason too: in a
  // season still being released, everything moves down and the last number is simply not out yet.)
  for (const f of files) {
    const now = assigned.get(f.key)!;
    const given = new Set(f.episodes.filter((e) => e.matched !== false).map((e) => e.episode));
    const dropped = catalogue.filter((c) => given.has(c.episode) && !taken.has(c.episode));
    if (now.length < given.size && dropped.length > 0 && f.minutes! > 1.15 * minutesOf(now)!) {
      problems.push(`${name(f)} is ${Math.round(f.minutes!)} minutes: too long for ${now.map(label).join('+')} alone, and ${dropped.map(label).join(', ')} would have no file`);
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const season = catalogue[0].season;
  const after = files.map((f) => ({
    ...f,
    episodes: assigned.get(f.key)!.map((c) => ({ ratingKey: '', season, episode: c.episode, title: c.title, matched: true })),
  }));
  const still = [...checkShowIdentity(after, new Map([[season, catalogue]])).values()];
  if (still.length > 0) return { ok: false, problems: [`the corrected season would still look wrong: ${still[0].detail}`] };
  return { ok: true, assigned };
}
