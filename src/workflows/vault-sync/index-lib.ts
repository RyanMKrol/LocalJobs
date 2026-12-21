// Pure helpers for the vault's `_index.tsv` files: reading a profile's facts and
// turning them into one row. No I/O, so everything here is unit-testable.

export const INDEX_FILE = '_index.tsv';

/** Joins the values of a list field. Not a comma: saved-list names contain commas. */
export const LIST_SEPARATOR = '; ';

export type Fm = Record<string, unknown>;

export interface ParsedFile {
  /** Vault-relative path, e.g. `Plex/Movies/1917 (2019).md`. */
  path: string;
  fm: Fm;
  body: string;
}

/** What the user's review says about one title, for the Plex join. */
export interface ReviewFacts { rating: string; date: string }

/** What a row may need from outside its own file. */
export interface RowContext {
  /** The user's reviews by tmdb_id, for the medium being indexed (Plex folders). */
  reviews: ReadonlyMap<string, ReviewFacts>;
  /** tmdb_ids in the matching Plex library (Reviews/Movies and Reviews/TV). */
  plexIds: ReadonlySet<string>;
  /** Paths of profiles that another profile of the same title replaces (Plex folders). */
  duplicates: ReadonlySet<string>;
}

function scalar(raw: string): unknown {
  const v = raw.trim();
  if (v === '' || v === 'null' || v === '~') return null;
  if (v.startsWith('"') || v.startsWith('[')) {
    try {
      return JSON.parse(v);
    } catch {
      // Not JSON after all. Keep the text, without its outer quotes.
      return v.replace(/^"|"$/g, '');
    }
  }
  return v;
}

/**
 * Read the YAML frontmatter the source workflows write: `key: value` lines whose
 * values are plain, double-quoted or an inline list, `#` comments, and one level
 * of nesting (Perfumes' `notes:`), which is returned as `notes.top`. This is not a
 * YAML parser. Returns null when the file has no frontmatter block.
 *
 * A line or two of stray text above the block is allowed (one perfume profile
 * opens with a sentence the model wrote to itself), but not a heading: a `---`
 * below a heading is a horizontal rule.
 */
export function parseFrontmatter(md: string): { fm: Fm; body: string } | null {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const open = lines.slice(0, 5).indexOf('---');
  if (open === -1 || lines.slice(0, open).some((l) => l.startsWith('#'))) return null;
  const text = lines.slice(open).join('\n');
  const end = text.indexOf('\n---', 3);
  if (end === -1) return null;
  const fm: Fm = {};
  let parent = '';
  for (const line of text.slice(4, end + 1).split('\n')) {
    const top = /^([A-Za-z_]\w*):(.*)$/.exec(line);
    if (top) {
      parent = top[1];
      fm[parent] = scalar(top[2]);
      continue;
    }
    const nested = /^ {2}([A-Za-z_]\w*):(.*)$/.exec(line);
    if (nested && parent) fm[`${parent}.${nested[1]}`] = scalar(nested[2]);
  }
  const afterFence = text.indexOf('\n', end + 1);
  return { fm, body: afterFence === -1 ? '' : text.slice(afterFence + 1) };
}

/** The text under a `## heading`, up to the next one. Empty when it is not there. */
export function section(body: string, heading: string): string {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const next = rest.findIndex((l) => l.startsWith('## '));
  return (next === -1 ? rest : rest.slice(0, next)).join('\n').trim();
}

/** The value of a `- Label: value` bullet, or '' when absent or "unknown". */
export function bullet(text: string, label: string): string {
  const prefix = `- ${label}:`;
  const line = text.split('\n').find((l) => l.startsWith(prefix));
  const v = line ? line.slice(prefix.length).trim() : '';
  return v === 'unknown' ? '' : v;
}

/** One table cell: no tabs or line breaks, so a row is always one line. */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = Array.isArray(value) ? value.map(cell).filter(Boolean).join(LIST_SEPARATOR) : String(value);
  return text.replace(/\s+/g, ' ').trim();
}

/** `1h 59m` → `119`, `2h` → `120`, `47m` → `47`. '' when it is not a duration. */
export function minutes(duration: string): string {
  const m = /^(?:(\d+)h)?\s*(?:(\d+)m)?$/.exec(duration.trim());
  if (!m || (!m[1] && !m[2])) return '';
  return String(Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0));
}

/** `62.2 GB` → `62.2`, `700 MB` → `0.7`, `1.2 TB` → `1228.8`. */
export function gigabytes(size: string): string {
  const m = /^([\d.]+)\s*(MB|GB|TB)$/.exec(size.trim());
  if (!m) return '';
  const n = Number(m[1]) * (m[2] === 'TB' ? 1024 : m[2] === 'MB' ? 1 / 1024 : 1);
  return String(Math.round(n * 10) / 10);
}

/** `DD-MM-YYYY` → `YYYY-MM-DD`. Anything else is returned as it came. */
export function isoDate(value: unknown): string {
  const v = cell(value);
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(v);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : v;
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * A week of opening hours on one line, with runs of equal days folded:
 * `Mon-Wed 5:30-11:00 PM; Thu-Sat 12:00-3:30 PM, 5:30-11:00 PM; Sun closed`.
 */
export function hoursSummary(hours: string): string {
  const runs: { from: string; to: string; value: string }[] = [];
  for (const day of DAYS) {
    const value = bullet(hours, day)
      .replace(/\s*[–-]\s*/g, '-')
      .replace(/^Open 24 hours$/, '24h')
      .replace(/^Closed$/, 'closed');
    if (!value) continue;
    const short = day.slice(0, 3);
    const last = runs[runs.length - 1];
    const previousDay = DAYS[DAYS.indexOf(day) - 1]?.slice(0, 3);
    if (last && last.value === value && last.to === previousDay) last.to = short;
    else runs.push({ from: short, to: short, value });
  }
  return runs.map((r) => `${r.from === r.to ? r.from : `${r.from}-${r.to}`} ${r.value}`).join(LIST_SEPARATOR);
}

type Column = [name: string, value: (f: ParsedFile, ctx: RowContext) => unknown];

const fm = (key: string): Column[1] => (f) => f.fm[key];
const inSection = (heading: string, label: string) => (f: ParsedFile) => bullet(section(f.body, heading), label);

/** A score from the per-source lines: `  - audience: 8.2 (imdb://image.rating)`. */
const sourceScore = (uri: string) => (f: ParsedFile) => {
  const line = section(f.body, 'Ratings').split('\n').find((l) => l.includes(`(${uri})`));
  return /:\s*([\d.]+)\s*\(/.exec(line ?? '')?.[1] ?? '';
};

const day = (key: string): Column[1] => (f) => cell(f.fm[key]).slice(0, 10);

const review = (part: keyof ReviewFacts): Column[1] => (f, ctx) => ctx.reviews.get(cell(f.fm.tmdb_id))?.[part] ?? '';

const PLEX_SCORES: Column[] = [
  ['audience', inSection('Ratings', 'Audience rating')],
  ['critic', inSection('Ratings', 'Critic rating')],
  ['imdb', sourceScore('imdb://image.rating')],
];

const PLEX_TAIL: Column[] = [
  ['content_rating', fm('content_rating')],
  ['countries', fm('countries')],
  ['tmdb_id', fm('tmdb_id')],
  ['duplicate', (f, ctx) => (ctx.duplicates.has(f.path) ? 'yes' : '')],
];

const SCREEN_REVIEW: Column[] = [
  ['rating', fm('rating')],
  ['review_date', fm('date')],
  ['title', fm('title')],
  ['year', fm('year')],
  ['on_plex', (f, ctx) => (ctx.plexIds.has(cell(f.fm.tmdb_id)) ? 'yes' : '')],
  ['tmdb_id', fm('tmdb_id')],
];

export interface IndexSpec {
  /** Vault-relative data folder the index sits in. */
  folder: string;
  /** Columns after `path`, left to right. */
  columns: Column[];
  /** The review folder joined on tmdb_id. */
  reviewsFrom?: string;
  /** The Plex folder whose tmdb_ids say whether a reviewed title is owned. */
  plexFrom?: string;
}

/**
 * Every index the vault gets. The column order is part of the contract with the
 * vault's CLAUDE.md files: a single regex can only combine filters left to right,
 * so changing the order breaks the recipes there. Add new columns at the end.
 *
 * Diary is left out on purpose and must stay out. Listening and Workouts hold a
 * handful of files each, which are quicker to read than to index.
 */
export const INDEX_SPECS: IndexSpec[] = [
  {
    folder: 'Places',
    columns: [
      ['city', fm('city')],
      ['country', fm('country')],
      ['type', fm('placeType')],
      ['status', fm('status')],
      ['want_to_go', (f) => ((Array.isArray(f.fm.lists) ? f.fm.lists : []).some((l) => /^want to go/i.test(String(l))) ? 'yes' : '')],
      ['cuisine', fm('cuisine')],
      ['vibe', fm('vibe')],
      ['price', fm('priceBand')],
      ['google_rating', fm('rating')],
      ['google_reviews', fm('reviewCount')],
      ['has_note', (f) => (section(f.body, 'Your notes') ? 'yes' : '')],
      ['lists', fm('lists')],
      ['good_for', fm('goodFor')],
      ['confidence', fm('confidence')],
      ['hours', (f) => hoursSummary(section(f.body, 'Hours'))],
      ['address', fm('address')],
    ],
  },
  {
    folder: 'Perfumes',
    columns: [
      ['name', fm('name')],
      ['brand', fm('brand')],
      ['concentration', fm('concentration')],
      ['my_rating', fm('personal_rating')],
      ['ownership', fm('personal_ownership')],
      ['my_hours', fm('personal_longevity_hours')],
      ['my_projection', fm('personal_projection')],
      ['my_seasons', fm('personal_seasons')],
      ['added', (f) => isoDate(f.fm.personal_date_added)],
      ['community_rating', (f) => /^[\d.]+/.exec(cell(f.fm.community_rating))?.[0] ?? ''],
      ['community_votes', (f) => /\(([\d,]+) votes?\)/.exec(cell(f.fm.community_rating))?.[1].replace(/,/g, '') ?? ''],
      ['longevity', fm('longevity')],
      ['sillage', fm('sillage')],
      ['season', fm('season')],
      ['time', fm('time')],
      ['gender', fm('gender')],
      ['accords', fm('accords')],
      ['notes', (f) => ['top', 'heart', 'base'].flatMap((k) => f.fm[`notes.${k}`] ?? [])],
      ['family', fm('family')],
      ['occasion', fm('occasion')],
      ['mood', fm('mood')],
    ],
  },
  {
    folder: 'Plex/Movies',
    reviewsFrom: 'Reviews/Movies',
    columns: [
      ['year', fm('year')],
      ['genres', fm('genres')],
      ['runtime_min', (f) => minutes(inSection('Technical', 'Duration')(f))],
      ['resolution', inSection('Technical', 'Resolution')],
      ...PLEX_SCORES,
      ['added', day('added_at')],
      ['my_rating', review('rating')],
      ['review_date', review('date')],
      ['size_gb', (f) => gigabytes(inSection('Technical', 'File size')(f))],
      ['directors', inSection('Cast & Crew', 'Director(s)')],
      ...PLEX_TAIL,
    ],
  },
  {
    folder: 'Plex/TV',
    reviewsFrom: 'Reviews/TV',
    columns: [
      ['year', fm('year')],
      ['genres', fm('genres')],
      ['seasons', inSection('Technical', 'Seasons')],
      ['episodes', inSection('Technical', 'Episodes')],
      ...PLEX_SCORES,
      ['added', day('added_at')],
      ['my_rating', review('rating')],
      ['review_date', review('date')],
      ['size_gb', (f) => gigabytes(inSection('Technical', 'Total library size')(f))],
      ['original_title', fm('original_title')],
      ...PLEX_TAIL,
    ],
  },
  { folder: 'Reviews/Movies', plexFrom: 'Plex/Movies', columns: SCREEN_REVIEW },
  { folder: 'Reviews/TV', plexFrom: 'Plex/TV', columns: SCREEN_REVIEW },
  {
    folder: 'Reviews/Books',
    columns: [
      ['rating', fm('rating')],
      ['review_date', fm('date')],
      ['title', fm('title')],
      ['author', fm('author')],
      ['pages', fm('page_count')],
      ['published', fm('first_published_year')],
      ['subjects', fm('subjects')],
    ],
  },
  {
    folder: 'Reviews/Albums',
    columns: [
      ['rating', fm('rating')],
      ['review_date', fm('date')],
      ['title', fm('title')],
      ['artist', fm('artist')],
      ['tracks', fm('track_count')],
      ['favourite_tracks', (f) => section(f.body, 'Highlights')],
      ['tags', fm('tags')],
    ],
  },
];

export function headerRow(spec: IndexSpec): string {
  return ['path', ...spec.columns.map(([name]) => name)].join('\t');
}

export function dataRow(spec: IndexSpec, file: ParsedFile, ctx: RowContext): string {
  return [cell(file.path), ...spec.columns.map(([, value]) => cell(value(file, ctx)))].join('\t');
}

/** The user's verdicts by tmdb_id. A title reviewed twice keeps the later review. */
export function reviewsByTmdbId(files: readonly ParsedFile[]): Map<string, ReviewFacts> {
  const out = new Map<string, ReviewFacts>();
  for (const f of files) {
    const id = cell(f.fm.tmdb_id);
    const facts = { rating: cell(f.fm.rating), date: cell(f.fm.date) };
    const seen = out.get(id);
    if (id && (!seen || facts.date > seen.date)) out.set(id, facts);
  }
  return out;
}

/**
 * The profiles that are not the newest one for their tmdb_id. Plex gives a title a
 * new key when it is re-added, which makes a second profile, and the vault never
 * deletes the first. Without this, counting rows overstates the library.
 */
export function duplicatePaths(files: readonly ParsedFile[]): Set<string> {
  const newest = new Map<string, ParsedFile>();
  const out = new Set<string>();
  const newer = (a: ParsedFile, b: ParsedFile): boolean => {
    const [x, y] = [cell(a.fm.updated_at), cell(b.fm.updated_at)];
    return x === y ? Number(a.fm.rating_key) > Number(b.fm.rating_key) : x > y;
  };
  for (const f of files) {
    const id = cell(f.fm.tmdb_id);
    if (!id) continue;
    const seen = newest.get(id);
    if (!seen || newer(f, seen)) {
      if (seen) out.add(seen.path);
      newest.set(id, f);
    } else {
      out.add(f.path);
    }
  }
  return out;
}

/** The whole index: a header, then one row per file sorted by path. */
export function renderIndex(spec: IndexSpec, files: readonly ParsedFile[], ctx: RowContext): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [headerRow(spec), ...sorted.map((f) => dataRow(spec, f, ctx))].join('\n') + '\n';
}
