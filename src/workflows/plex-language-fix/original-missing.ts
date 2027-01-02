// A file that does not have its title's original language: how it is recognised, and
// what the owner is told about it. Pure, so that evaluate.ts only has to call it.
import { isCommentary, isInLanguage } from './lib.js';
import type { OriginalMissing, PlexStream } from './types.js';

/**
 * What a file has instead of its title's original language, or null when there is
 * nothing to report.
 *
 * An English title with an unlabelled track is not reported. That is nearly always the
 * English track (1,163 files in December 2026), so a warning would say nothing.
 */
export function findOriginalMissing(streams: PlexStream[], originalLanguage: string | undefined): OriginalMissing | null {
  // TMDB writes "xx" for a title without speech.
  if (!originalLanguage || originalLanguage === 'xx') return null;
  const audio = streams.filter((s) => s.streamType === 2 && !isCommentary(s));
  if (audio.length === 0 || audio.some((s) => isInLanguage(s, originalLanguage))) return null;
  const codes = audio.map((s) => s.languageTag?.toLowerCase().split('-')[0] ?? 'und');
  // "mul" is several languages in one track, surely the original among them. "zxx" is a
  // track without speech.
  if (codes.includes('mul') || codes.includes('zxx')) return null;
  const labels = codes.filter((c) => c !== 'und' && c !== 'unk');
  const unlabelled = labels.length < codes.length;
  if (unlabelled && originalLanguage === 'en') return null;
  const present = [...new Set(labels)];
  return { original: originalLanguage, present, unlabelled };
}

const names = new Intl.DisplayNames(['en'], { type: 'language' });

/** "fr" -> "French". "cn" is TMDB's own code for Cantonese, which nothing else knows. */
export function languageName(code: string): string {
  if (code === 'cn') return 'Cantonese';
  try {
    return names.of(code) ?? code;
  } catch {
    return code; // not a well-formed language code
  }
}

const list = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** "made in French, the file has English" */
export function describeMissing(m: OriginalMissing, files = 1): string {
  const has = [...m.present.map(languageName), ...(m.unlabelled ? ['a track with no language label'] : [])];
  return `made in ${languageName(m.original)}, the ${files === 1 ? 'file has' : 'files have'} ${list(has)}`;
}

export interface MissingFile {
  /** A film's title, or "<show> — S01E01". */
  name: string;
  seasonEpisode?: string;
  missing: OriginalMissing;
}

/** One message for everything a run found: a line per film, and a line per season that misses the same thing. */
export function missingOriginalsMessage(files: MissingFile[]): { title: string; body: string } {
  const titles = new Set<string>();
  const lines = new Map<string, { title: string; files: MissingFile[] }>();
  for (const f of files) {
    const title = f.seasonEpisode ? f.name.replace(` — ${f.seasonEpisode}`, '') : f.name;
    titles.add(title);
    const key = [title, f.seasonEpisode?.replace(/E.*/, '') ?? '', describeMissing(f.missing)].join('|');
    const line = lines.get(key) ?? { title, files: [] };
    line.files.push(f);
    lines.set(key, line);
  }
  const body = [...lines.values()].map(({ title, files: group }) => {
    const [first] = group;
    const where = !first.seasonEpisode ? '' : group.length === 1 ? ` ${first.seasonEpisode}` : ` ${first.seasonEpisode.replace(/E.*/, '')} (${group.length} episodes)`;
    return `${title}${where}: ${describeMissing(first.missing, group.length)}`;
  });
  return {
    title: `Original language missing: ${titles.size} title${titles.size === 1 ? '' : 's'}`,
    body: [...body, '', 'The label or the language from TMDB can be wrong, so listen before replacing a file.'].join('\n'),
  };
}
