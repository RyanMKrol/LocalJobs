// Unit tests for the vault index helpers. Self-asserting: throws on failure.
import assert from 'node:assert/strict';

import {
  INDEX_SPECS,
  bullet,
  cell,
  duplicatePaths,
  gigabytes,
  headerRow,
  hoursSummary,
  isoDate,
  minutes,
  parseFrontmatter,
  renderIndex,
  reviewsByTmdbId,
  section,
  type ParsedFile,
} from './index-lib.js';

// ── Frontmatter: quoted strings, lists with commas inside, null, comments, nesting ──
const parsed = parseFrontmatter(
  '---\n# ── Identity ──\nname: "Say \\"hi\\": a place"\nlists: ["Want to Go - London, Bars", "Sights"]\n' +
  'seasonal: null\nyear: 1985\nnotes:\n  top: ["iris", "vervain"]\n  base: []\n---\n\n## Overview\ntext\n',
)!;
assert.equal(parsed.fm.name, 'Say "hi": a place');
assert.deepEqual(parsed.fm.lists, ['Want to Go - London, Bars', 'Sights']);
assert.equal(parsed.fm.seasonal, null);
assert.equal(parsed.fm.year, '1985');
assert.deepEqual(parsed.fm['notes.top'], ['iris', 'vervain']);
assert.equal(parsed.body.trim(), '## Overview\ntext');
assert.equal(parseFrontmatter('# No frontmatter'), null);
assert.equal(parseFrontmatter('--- Here is the profile.\n\n---\nname: "X"\n---\nbody')?.fm.name, 'X');
assert.equal(parseFrontmatter('# Title\n\n---\nname: X\n---\n'), null);
assert.equal(parseFrontmatter('---\nname: never closed\n'), null);

// ── Cells can never break the table ──
assert.equal(cell('a\tb\r\nc'), 'a b c');
assert.equal(cell(['x, y', 'z']), 'x, y; z');
assert.equal(cell(null), '');
assert.equal(cell(0), '0');

// ── Small conversions ──
assert.equal(minutes('1h 59m'), '119');
assert.equal(minutes('2h'), '120');
assert.equal(minutes('47m'), '47');
assert.equal(minutes('unknown'), '');
assert.equal(gigabytes('62.2 GB'), '62.2');
assert.equal(gigabytes('700 MB'), '0.7');
assert.equal(gigabytes('1.2 TB'), '1228.8');
assert.equal(isoDate('17-07-2026'), '2026-07-17');
assert.equal(isoDate(null), '');

// ── Body sections and bullets ──
const body = '## Ratings\n\n- Critic rating: unknown\n- Audience rating: 8\n\n## Technical\n\n- Duration: 2h\n';
assert.equal(bullet(section(body, 'Ratings'), 'Audience rating'), '8');
assert.equal(bullet(section(body, 'Ratings'), 'Critic rating'), '');
assert.equal(section(body, 'Nope'), '');

// ── Hours fold equal neighbours, and only neighbours ──
assert.equal(
  hoursSummary('- Monday: 5:30 – 11:00 PM\n- Tuesday: 5:30 – 11:00 PM\n- Wednesday: Closed\n- Thursday: 5:30 – 11:00 PM\n- Saturday: 5:30 – 11:00 PM\n- Sunday: Open 24 hours'),
  'Mon-Tue 5:30-11:00 PM; Wed closed; Thu 5:30-11:00 PM; Sat 5:30-11:00 PM; Sun 24h',
);
assert.equal(hoursSummary(''), '');

// ── Rows: sorted, one cell per column, joined to reviews ──
const file = (path: string, md: string): ParsedFile => {
  const p = parseFrontmatter(md)!;
  return { path, ...p };
};
const movies = INDEX_SPECS.find((s) => s.folder === 'Plex/Movies')!;
const movie = (title: string, id: number): ParsedFile => file(`Plex/Movies/${title} (2019).md`,
  `---\ntitle: "${title}"\nyear: 2019\ntmdb_id: ${id}\ngenres: ["Drama", "War"]\nadded_at: "2022-10-02T18:34:19.000Z"\n---\n\n` +
  '## Cast & Crew\n\n- Director(s): Sam Mendes\n\n## Ratings\n\n- Audience rating: 8.8\n- Per-source:\n  - audience: 8.2 (imdb://image.rating)\n\n' +
  '## Technical\n\n- Duration: 1h 59m\n- Resolution: 4k\n- File size: 62.2 GB\n');
const reviewOf = (id: number, rating: number, date: string): ParsedFile =>
  file(`Reviews/Movies/${id}-${date}.md`, `---\nrating: ${rating}\ndate: "${date}"\ntmdb_id: ${id}\n---\n`);

// Two reviews of one film keep the later one, and a 0 is a rating, not a blank.
const reviews = reviewsByTmdbId([reviewOf(1, 4, '2024-01-01'), reviewOf(1, 0, '2025-01-01'), reviewOf(1, 3, '2023-01-01')]);
const lines = renderIndex(movies, [movie('B', 2), movie('A', 1)], { reviews, plexIds: new Set(), duplicates: new Set(['Plex/Movies/B (2019).md']) }).split('\n');
assert.equal(lines.length, 4, 'header, two rows and the final line break');
const columns = lines[0].split('\t');
const row = (line: string) => Object.fromEntries(line.split('\t').map((v, i) => [columns[i], v]));
assert.equal(lines[1].split('\t').length, columns.length);
assert.deepEqual(
  { ...row(lines[1]) },
  {
    path: 'Plex/Movies/A (2019).md', year: '2019', genres: 'Drama; War', runtime_min: '119', resolution: '4k', audience: '8.8',
    critic: '', imdb: '8.2', added: '2022-10-02', my_rating: '0', review_date: '2025-01-01', size_gb: '62.2',
    directors: 'Sam Mendes', content_rating: '', countries: '', tmdb_id: '1', duplicate: '',
  },
);
assert.equal(row(lines[2]).my_rating, '', 'no review leaves the cell blank');

assert.equal(row(lines[2]).duplicate, 'yes');

// ── One profile per title counts: the last one Plex updated, then the higher key ──
const plexFile = (name: string, id: string, updated: string, key: number): ParsedFile =>
  ({ path: name, fm: { tmdb_id: id, updated_at: updated, rating_key: String(key) }, body: '' });
assert.deepEqual([...duplicatePaths([
  plexFile('old', '1', '2026-01-01', 9), plexFile('new', '1', '2026-02-01', 5), plexFile('older', '1', '2025-01-01', 1),
  plexFile('low', '2', '2026-01-01', 99), plexFile('high', '2', '2026-01-01', 100),
  plexFile('no id a', '', '2026-01-01', 1), plexFile('no id b', '', '2026-01-01', 2),
])].sort(), ['low', 'old', 'older']);

// ── Every index starts with the path, has no repeated column, and is never the diary ──
for (const spec of INDEX_SPECS) {
  const names = headerRow(spec).split('\t');
  assert.equal(names[0], 'path');
  assert.equal(new Set(names).size, names.length, `${spec.folder} repeats a column`);
  assert.ok(!spec.folder.startsWith('Diary'), 'the diary must never be indexed');
}

console.log('vault-sync index-lib tests passed');
