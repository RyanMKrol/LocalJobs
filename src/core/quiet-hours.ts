// Quiet hours: the part of the night set aside for long workflows.
//
// The daemon cannot be restarted safely while a workflow run is in flight
// (`scripts/safe-restart.sh` refuses, because a restart hard-kills the run). A short
// run is no trouble: wait a minute and try again. A long one blocks every deploy
// for as long as it lasts. So a workflow that says it takes a while
// (`expectedMinutes` on its manifest) must be scheduled to start and finish
// inside the quiet hours, when nobody is deploying anything. Outside them a
// restart is then only ever held up by something short.
//
// The rule is checked in two places: when the registry loads (a manifest that
// breaks it stops the daemon), and when the dashboard edits a schedule (the API
// answers 400). Pure, so both callers and the tests share it.
import { Cron } from 'croner';

/** A workflow expected to run at least this long must stay inside the quiet hours. */
export const LONG_RUN_MINUTES = 15;

/** How many upcoming fires of a schedule are checked (covers daily, weekly and monthly patterns). */
const FIRES_CHECKED = 60;

export interface QuietHours {
  /** Minutes after local midnight the window opens. */
  startMin: number;
  /** Minutes after local midnight it closes. Smaller than `startMin` when it crosses midnight. */
  endMin: number;
  /** As written, for messages: "02:00-07:00". */
  label: string;
}

/** Parse "HH:MM-HH:MM" (local time). Returns null for anything else, or an empty window. */
export function parseQuietHours(raw: string): QuietHours | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(raw);
  if (!m) return null;
  const [h1, m1, h2, m2] = m.slice(1).map(Number);
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return null;
  const startMin = h1 * 60 + m1;
  const endMin = h2 * 60 + m2;
  if (startMin === endMin) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { startMin, endMin, label: `${pad(h1)}:${pad(m1)}-${pad(h2)}:${pad(m2)}` };
}

const hhmm = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/**
 * Why `schedule` is not allowed for this workflow, or null when it is fine.
 *
 * Only a workflow that declares `expectedMinutes` of `LONG_RUN_MINUTES` or more is
 * restricted: each of its scheduled starts must fall inside the quiet hours, with
 * `expectedMinutes` of room left before they end. A workflow with no schedule
 * (manual only) and a short workflow are always fine. Times are local, which is
 * how croner reads the cron expression too.
 */
export function scheduleProblem(
  def: { name: string; expectedMinutes?: number },
  schedule: string | null | undefined,
  quiet: QuietHours,
  from: Date = new Date(),
): string | null {
  const expected = def.expectedMinutes ?? 0;
  if (!schedule || expected < LONG_RUN_MINUTES) return null;

  const windowLen = (quiet.endMin - quiet.startMin + 1440) % 1440;
  if (expected > windowLen) {
    return (
      `workflow "${def.name}" expects to run for ${expected} min, which is longer than the quiet hours ` +
      `(${quiet.label}) it has to fit inside`
    );
  }

  let fires: Date[];
  try {
    fires = new Cron(schedule, { paused: true }).nextRuns(FIRES_CHECKED, from);
  } catch {
    return null; // not a valid cron expression: reported by whoever validates that
  }
  for (const fire of fires) {
    const sinceOpen = (fire.getHours() * 60 + fire.getMinutes() - quiet.startMin + 1440) % 1440;
    if (sinceOpen + expected <= windowLen) continue;
    const ends = new Date(fire.getTime() + expected * 60_000);
    return (
      `workflow "${def.name}" expects to run for ${expected} min, so a start at ${hhmm(fire)} (schedule "${schedule}") ` +
      `would have it running until about ${hhmm(ends)}, outside the quiet hours (${quiet.label}). A long workflow ` +
      `must start and finish inside them, so it never blocks a daemon restart during the day. Move the schedule, ` +
      `or change LOCALJOBS_QUIET_HOURS`
    );
  }
  return null;
}
