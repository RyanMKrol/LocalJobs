// The data the plex-episode-check stages hand over, in the work_items ledger:
//
//   order ──orders──▶ survey ──seasons──▶ correct
//     └─────────────orders──────────────────▲
import { fromChecks, ledgerArtifact, successRows } from '../../engine/index.js';
import { pathKey, posixDirname } from '../plex-rename/naming.js';
import type { FileMove } from './moves.js';

/**
 * correct: the right numbers are certain. person: they are not, somebody has to look.
 * refresh: the numbers are right and Plex shows an old title.
 */
export type SeasonVerdict = 'correct' | 'person' | 'refresh';

/** One season whose files don't agree with what Plex says they are. */
export interface SeasonDetail {
  name: string;
  verdict: SeasonVerdict;
  showKey: string;
  season: number;
  /** Plex's library root and season folder the files are in. */
  folder: string;
  files: number;
  /** What first gave it away, in words. */
  example: string;
  /** person: why it can't be corrected automatically. */
  problems: string[];
  /** correct: every file that gets a new name, Plex-side. */
  moves: FileMove[];
  /** correct: what Plex should show for each new path afterwards. */
  expect: { path: string; episodes: number[] }[];
  /** correct: every file in the season, moving or not, so the stage can check nothing changed since. */
  allFiles: { path: string; bytes: number }[];
}

const SOUND =
  'Every season to correct has at least one rename, every rename stays inside its own folder with a known size, no two files get the same name, and no name is taken by a file that is staying.';
const detailOf = (d: unknown) => d as SeasonDetail | null;
const VERDICTS: Record<SeasonVerdict, string> = { correct: 'Can be corrected', person: 'Needs a person', refresh: 'Plex needs a refresh' };

/** Why a season can't be handed to the stage that renames, or null when it can. */
export function unsound(d: SeasonDetail): string | null {
  if (d.moves.length === 0) return 'no renames';
  const targets = new Set<string>();
  const leaving = new Set(d.moves.map((m) => pathKey(m.from)));
  const staying = new Set(d.allFiles.map((f) => pathKey(f.path)).filter((p) => !leaving.has(p)));
  for (const m of d.moves) {
    if (!m.from || !m.to || !(m.bytes > 0) || m.from === m.to) return `malformed rename of ${m.from}`;
    if (posixDirname(m.from) !== posixDirname(m.to)) return `${m.from} would leave its folder`;
    const t = pathKey(m.to);
    if (targets.has(t)) return `two files would be called ${m.to}`;
    if (staying.has(t)) return `the name is taken: ${m.to}`;
    targets.add(t);
  }
  return null;
}

export const doubtfulSeasons = ledgerArtifact({
  key: 'plex-episode-check-survey',
  description: "Every TV season whose files don't agree with what Plex says they are, and whether the right numbers are certain. One ledger row per season, re-recorded every run.",
  shape: {
    summary: 'The seasons with doubtful episode numbers, with the exact renames for the ones that can be corrected.',
    format: 'work_items ledger rows for job "plex-episode-check-survey"',
    expectations: [{ label: SOUND, detail: 'The bar the correct stage relies on before it renames anything.' }],
  },
  readRows: successRows,
  check(rows) {
    const bad = rows.flatMap((r) => {
      const d = detailOf(r.detail);
      const why = d?.verdict === 'correct' ? unsound(d) : null;
      return why ? [`${r.itemKey}: ${why}`] : [];
    });
    return fromChecks([{ label: SOUND, ok: bad.length === 0, actual: bad.length === 0 ? `${rows.length} season(s)` : bad.slice(0, 5).join(' · ') }], `${rows.length} season(s)`);
  },
  summary: (rows) => {
    const n = (v: SeasonVerdict) => rows.filter((r) => detailOf(r.detail)?.verdict === v).length;
    return `${n('correct')} can be corrected, ${n('person')} need a person, ${n('refresh')} need a Plex refresh`;
  },
  items: (rows) => rows.map((r) => {
    const d = detailOf(r.detail);
    return { id: r.itemKey, title: d?.name ?? r.itemKey, fields: d ? [
      { label: 'Verdict', value: VERDICTS[d.verdict] },
      { label: 'Why it was stopped', value: d.example },
      ...(d.problems.length > 0 ? [{ label: 'Why it needs a person', value: d.problems.slice(0, 3).join(' · ') }] : []),
      ...(d.moves.length > 0 ? [{ label: 'Files to rename', value: `${d.moves.length} of ${d.files}` }] : []),
    ] : [] };
  }),
});

export interface CorrectedDetail {
  name: string;
  correctedAt: string;
  moves: FileMove[];
  /** The undo record. */
  record: string;
  /** Did Plex show every file under its new number before the stage stopped waiting? */
  seenInPlex: boolean;
}

export const correctedSeasons = ledgerArtifact({
  key: 'plex-episode-check-correct',
  description: 'Every season whose episode numbers were corrected, with the renames made.',
  readRows: successRows,
  check: (rows) => fromChecks([{ label: 'The ledger is readable (nothing may have been corrected yet).', ok: true, actual: `${rows.length} season(s)` }], `${rows.length} season(s)`),
  summary: (rows) => `${rows.length} season(s) corrected`,
  items: (rows) => rows.map((r) => {
    const d = r.detail as CorrectedDetail | null;
    return { id: r.itemKey, title: d?.name ?? r.itemKey, fields: d ? [
      { label: 'Files renamed', value: String(d.moves.length) },
      { label: 'Plex shows the new numbers', value: d.seenInPlex ? 'yes' : 'not yet when the run ended' },
    ] : [] };
  }),
});

/**
 * switched: Plex now numbers the show by this order. ready: certain, but not switched yet (the cap, or the off switch).
 * person: another order looks better, and somebody has to look.
 */
export interface OrderDetail {
  name: string;
  verdict: 'switched' | 'ready' | 'person';
  /** TMDB's name for the order, and what Plex calls it in the show's setting. */
  order: string;
  value: string;
  files: number;
  /** How many files get another episode with it. */
  changed: number;
  example: string;
  problems: string[];
  /** switched: the folder with the undo record and the posters. */
  record?: string;
  switchedAt?: string;
}

const ORDER_VERDICTS: Record<OrderDetail['verdict'], string> = { switched: 'Switched', ready: 'Can be switched', person: 'Needs a person' };
const SWITCHED_KNOWN = 'Every switched show has an undo record.';

export const showOrders = ledgerArtifact({
  key: 'plex-episode-check-order',
  description: "Every show whose files follow another TMDB episode order than the one Plex uses, and whether it was switched. One ledger row per show.",
  readRows: successRows,
  check(rows) {
    const bad = rows.filter((r) => { const d = r.detail as OrderDetail | null; return d?.verdict === 'switched' && !d.record; });
    return fromChecks([{ label: SWITCHED_KNOWN, ok: bad.length === 0, actual: bad.length === 0 ? `${rows.length} show(s)` : bad.map((r) => r.itemKey).join(', ') }], `${rows.length} show(s)`);
  },
  summary: (rows) => {
    const n = (v: OrderDetail['verdict']) => rows.filter((r) => (r.detail as OrderDetail | null)?.verdict === v).length;
    return `${n('switched')} switched, ${n('ready')} can be switched, ${n('person')} need a person`;
  },
  items: (rows) => rows.map((r) => {
    const d = r.detail as OrderDetail | null;
    return { id: r.itemKey, title: d?.name ?? r.itemKey, fields: d ? [
      { label: 'Verdict', value: ORDER_VERDICTS[d.verdict] },
      { label: 'Episode order', value: d.order },
      { label: 'Files that get another episode', value: `${d.changed} of ${d.files}` },
      ...(d.problems.length > 0 ? [{ label: 'Why it needs a person', value: d.problems.join(' · ') }] : []),
    ] : [] };
  }),
});
