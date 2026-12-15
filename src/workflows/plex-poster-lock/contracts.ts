import { fromChecks, inlineArtifact } from '../../engine/index.js';

export interface LockedTitle {
  label: string;
  library: string;
  ratingKey: string;
}

export interface LockResult {
  /** Titles with a poster in looked-after libraries. */
  checked: number;
  alreadyLocked: number;
  locked: LockedTitle[];
  failed: (LockedTitle & { error: string })[];
}

/** What one run locked. Small, so it is kept in the run record. */
export const lockResult = inlineArtifact<LockResult>({
  key: 'plex-poster-lock-result',
  description: 'Which posters this run locked, so that a Plex metadata refresh can no longer replace them.',
  check: (v) => fromChecks([
    { label: 'Checked at least one title', ok: typeof v?.checked === 'number' && v.checked > 0, actual: `${v?.checked ?? 0} title(s)` },
    { label: 'Every title is accounted for', ok: v?.alreadyLocked + v?.locked?.length + v?.failed?.length === v?.checked, actual: `${v?.alreadyLocked} + ${v?.locked?.length} + ${v?.failed?.length} of ${v?.checked}` },
  ]),
  summary: (v) => `${v.locked.length} locked, ${v.alreadyLocked} already were${v.failed.length ? `, ${v.failed.length} FAILED` : ''}`,
  count: (v) => v.locked.length,
  items: (v) => [
    ...v.failed.map((f) => ({ id: f.ratingKey, title: f.label, status: 'failed' as const, fields: [{ label: 'Library', value: f.library }, { label: 'Error', value: f.error }] })),
    ...v.locked.map((l) => ({ id: l.ratingKey, title: l.label, status: 'success' as const, fields: [{ label: 'Library', value: l.library }] })),
  ],
});
