/**
 * Which episode order do a show's files follow? PURE computation, no IO.
 *
 * TMDB keeps several orders for many shows, and Plex can be told per show which one to number by.
 * When the files follow another order than the usual one, nothing is wrong with the files: Plex is
 * reading the wrong list, and the cure is a setting, not a rename. (Inside Job: TMDB files both parts
 * as one season, so all of "season 2" had no title.)
 *
 * There is no "best fit" here. A nearly right order still gives wrong titles, so an order is only
 * accepted when it fits EVERY file, and every episode that would change is proven by the title the file
 * arrived with. Numbers and running times alone are not proof: any list of the right length would do.
 */
import { isGenericTitle, normaliseTitle, parseEvidenceName, titleSimilarity, type IdentityFile } from '../plex-rename/identity.js';
import { plexOrderValue, type EpisodeOrder, type OrderEntry, type ShowOrdering } from '../plex-rename/catalogue.js';

/** A title this close is the same title. */
const SAME_TITLE = 0.85;
/** Below this it is another title. In between it is neither proof nor contradiction. */
const OTHER_TITLE = 0.6;

/** proven: the title agrees. silent: nothing to compare. unsure: close, or the length is off. wrong: another title, or no such number. */
type Fit = 'proven' | 'silent' | 'unsure' | 'wrong';

export interface FileFit {
  file: IdentityFile;
  fit: Fit;
  entries: OrderEntry[];
  /** For unsure and wrong: why, in words. */
  why?: string;
}

export interface OrderFile extends IdentityFile {
  watched?: boolean;
}

export type OrderAnswer =
  /** The order Plex uses fits, or no other one is any better. */
  | { kind: 'fine' }
  /** One order fits everything, and the files prove it. */
  | { kind: 'switch'; order: EpisodeOrder; changed: FileFit[]; example: string }
  /** Another order looks better, but not certain. */
  | { kind: 'person'; order: EpisodeOrder; problems: string[]; changed: number; example: string };

const label = (s: number, e: number) => `s${String(s).padStart(2, '0')}e${String(e).padStart(2, '0')}`;
const numbers = (f: IdentityFile) => f.episodes.map((e) => label(e.season, e.episode)).join('+');

export function fitFile(file: IdentityFile, byNumber: ReadonlyMap<string, OrderEntry>): FileFit {
  const found = file.episodes.map((e) => byNumber.get(`${e.season}x${e.episode}`));
  if (found.length === 0 || found.some((e) => !e)) return { file, fit: 'wrong', entries: [], why: `has no episode ${numbers(file)}` };
  const entries = found as OrderEntry[];
  const { title } = parseEvidenceName(file.evidenceName);
  const real = entries.map((e) => e.title).filter((t) => t && !isGenericTitle(t));
  const minutes = entries.every((e) => e.minutes) ? entries.reduce((sum, e) => sum + e.minutes!, 0) : undefined;
  const ratio = file.minutes && minutes ? file.minutes / minutes : 1;
  if (title && real.length > 0) {
    const score = Math.max(titleSimilarity(title, normaliseTitle(real.join(' & '))), ...real.map((t) => titleSimilarity(title, normaliseTitle(t))));
    if (score < OTHER_TITLE) return { file, fit: 'wrong', entries, why: `calls ${numbers(file)} "${real.join('" + "')}", and the file arrived as "${file.evidenceName}"` };
    if (score < SAME_TITLE) return { file, fit: 'unsure', entries, why: `calls ${numbers(file)} "${real.join('" + "')}", which is only close to "${file.evidenceName}"` };
  }
  if (ratio < 0.6 || ratio > 1.6) return { file, fit: 'unsure', entries, why: `gives ${numbers(file)} ${Math.round(minutes!)} minutes, and the file is ${Math.round(file.minutes!)}` };
  return { file, fit: title && real.length > 0 ? 'proven' : 'silent', entries };
}

const index = (entries: OrderEntry[]) => new Map(entries.map((e) => [`${e.season}x${e.episode}`, e]));
const same = (a: FileFit, b: FileFit) => a.entries.map((e) => e.aired).join() === b.entries.map((e) => e.aired).join();
/** Two orders that agree about today's files can part ways later: the one split into seasons keeps up with a show still running. */
const bySeasons = (o: EpisodeOrder) => (/season/i.test(o.name) ? 1 : 0);
const count = (fits: FileFit[], ...kinds: Fit[]) => fits.filter((f) => kinds.includes(f.fit)).length;

/** Does TMDB's usual list get any file wrong? If not, no other order needs looking at. */
export function usualListIsWrong(files: OrderFile[], usual: OrderEntry[]): boolean {
  const byNumber = index(usual);
  return files.some((f) => fitFile(f, byNumber).fit === 'wrong');
}

/**
 * `files` must be every numbered file of the show, `usual` TMDB's broadcast list for all its seasons.
 * Only orders Plex offers for this show are considered.
 */
export function chooseOrder(files: OrderFile[], usual: OrderEntry[], orders: EpisodeOrder[], ordering: ShowOrdering): OrderAnswer {
  const offered = new Set(ordering.offers.map((o) => o.value));
  const usable = orders.filter((o) => offered.has(plexOrderValue(o.id)));
  const usualIndex = index(usual);
  const now = files.map((f) => fitFile(f, usualIndex));
  const wrongNow = count(now, 'wrong');
  if (files.length === 0 || usable.length === 0 || wrongNow === 0) return { kind: 'fine' };

  const looked = usable.map((order) => {
    const byNumber = index(order.entries);
    const fits = files.map((f) => fitFile(f, byNumber));
    const changed = fits.filter((f, i) => !same(f, now[i]));
    return { order, fits, changed, wrong: count(fits, 'wrong') };
  });
  const least = Math.min(...looked.map((l) => l.wrong));
  // Not clearly better: a show with foreign or fancy names reads as wrong under every order.
  if (least > wrongNow / 2) return { kind: 'fine' };
  const best = looked.filter((l) => l.wrong === least).sort((a, b) => count(b.fits, 'proven') - count(a.fits, 'proven') || count(a.fits, 'unsure') - count(b.fits, 'unsure') || bySeasons(b.order) - bySeasons(a.order) || b.order.entries.length - a.order.entries.length);
  const top = best[0];

  const problems: string[] = [];
  const list = (fits: FileFit[], what: string) => {
    if (fits.length > 0) problems.push(`${what}: ${fits.slice(0, 3).map((f) => `"${top.order.name}" ${f.why ?? `has nothing to prove ${numbers(f.file)}`}`).join('; ')}${fits.length > 3 ? `; and ${fits.length - 3} more` : ''}`);
  };
  list(top.fits.filter((f) => f.fit === 'wrong'), 'It does not fit every file');
  list(top.changed.filter((f) => f.fit === 'unsure'), 'Not a clear match');
  const silent = top.changed.filter((f) => f.fit === 'silent');
  if (silent.length > 0) problems.push(`${silent.length} of the ${top.changed.length} file(s) that would change arrived without a title, so only their numbers and lengths fit`);
  // Several orders may be the same list under two names. If they disagree about even one file, it is a guess.
  const rival = best.slice(1).find((l) => count(l.fits, 'proven') === count(top.fits, 'proven') && l.fits.some((f, i) => !same(f, top.fits[i])));
  if (rival) problems.push(`"${rival.order.name}" fits just as well and numbers some files differently`);
  const watched = files.filter((f, i) => f.watched && !same(top.fits[i], now[i]));
  if (watched.length > 0) problems.push(`${watched.length} file(s) that would change have a watched mark or a resume point`);

  const first = now.find((f) => f.fit === 'wrong')!;
  const example = `Plex's usual list ${first.why}`;
  return problems.length === 0
    ? { kind: 'switch', order: top.order, changed: top.changed, example }
    : { kind: 'person', order: top.order, problems, changed: top.changed.length, example };
}
