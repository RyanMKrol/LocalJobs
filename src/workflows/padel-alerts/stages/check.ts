import { isWorkItemDone, markWorkItem } from '../../../db/store.js';
import type { JobContext } from '../../../engine/index.js';
import { groupEvents, isBookable, normaliseName, readTimetable, type PadelEvent } from '../club.js';
import { emailSettings, WATCHED_ACTIVITIES } from '../config.js';
import { buildMail, sendViaSmtp, type SendMail } from '../email.js';
import { recordCheck, type CheckOutcome } from '../status.js';
import type { push } from '../../../core/notifier.js';

/** The ledger's key-space: one row per event already emailed about. */
export const CHECK_JOB = 'padel-alerts-check';

export interface CheckedEvent extends PadelEvent { outcome: 'emailed' | 'already emailed' | 'full' | 'not bookable' | 'email failed' }
export interface CheckResult { checkedAt: string; weeksRead: number; events: CheckedEvent[] }

export interface CheckOptions {
  report: (r: CheckResult) => void;
  now?: Date;
  fetchFn?: typeof fetch;
  sendMail?: SendMail;
  push?: typeof push;
  watched?: readonly string[];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function runCheck(ctx: JobContext, o: CheckOptions): Promise<void> {
  const now = o.now ?? new Date();
  const outcome: CheckOutcome = { problem: null, snapshot: null, emailed: [] };
  try {
    outcome.problem = await check(ctx, o, now, outcome);
  } catch (e) {
    outcome.problem = messageOf(e);
    throw e;
  } finally {
    await recordCheck(ctx, outcome, now, o.push);
  }
}

/**
 * One check. Fills in `outcome` as it goes, so what did happen is recorded even if it then fails.
 * Returns a problem worth watching that did not stop the check, or null.
 */
async function check(ctx: JobContext, o: CheckOptions, now: Date, outcome: CheckOutcome): Promise<string | null> {
  const watched = o.watched ?? WATCHED_ACTIVITIES;
  ctx.log(`Watching: ${watched.join(', ')}`);

  let send = o.sendMail;
  if (!send) {
    const settings = emailSettings();
    send = (mail) => sendViaSmtp(mail, settings);
  }

  const timetable = await readTimetable(now, o.fetchFn);
  const problems = [...timetable.errors];
  for (const p of timetable.errors) ctx.log(p, 'error');
  ctx.log(`Read ${timetable.weeksRead} week(s), ${timetable.activities.length} activities.`);

  const events: CheckedEvent[] = [];
  for (const ev of groupEvents(timetable.activities, watched)) {
    const label = `${ev.name}, ${ev.date} ${ev.start}`;
    if (!isBookable(ev.date, ev.start, now)) {
      events.push({ ...ev, outcome: 'not bookable' });
    } else if (ev.free === 0) {
      events.push({ ...ev, outcome: 'full' });
    } else if (isWorkItemDone(CHECK_JOB, ev.key, 1)) {
      events.push({ ...ev, outcome: 'already emailed' });
      ctx.log(`${label}: ${ev.free} free, already emailed`);
    } else {
      try {
        await send(buildMail(ev));
        // Marked only once the mail server has accepted it, so a failed send is tried again.
        markWorkItem(CHECK_JOB, ev.key, 'success', {
          detail: { name: label, places: ev.free, emailedAt: now.toISOString(), url: ev.courts.find((c) => c.free > 0)?.url },
        });
        outcome.emailed.push(label);
        events.push({ ...ev, outcome: 'emailed' });
        ctx.log(`${label}: ${ev.free} free, EMAILED`);
      } catch (e) {
        events.push({ ...ev, outcome: 'email failed' });
        problems.push(`${label}: ${messageOf(e)}`);
        ctx.log(`${label}: ${ev.free} free, but the email failed: ${messageOf(e)}`, 'error');
      }
    }
  }

  if (timetable.weeksRead > 0) {
    outcome.snapshot = {
      at: now.toISOString(), weeksRead: timetable.weeksRead, activitiesRead: timetable.activities.length, watching: watched,
      events: events.map(({ name, date, start, free, outcome: what }) => ({ name, date, start, free, outcome: what })),
    };
  }
  o.report({ checkedAt: now.toISOString(), weeksRead: timetable.weeksRead, events });
  const count = (x: CheckedEvent['outcome']): number => events.filter((e) => e.outcome === x).length;
  ctx.log(`${events.length} watched event(s): ${count('emailed')} emailed, ${count('already emailed')} already emailed, ${count('full')} full, ${count('not bookable')} not bookable now.`);
  ctx.progress(100, `${count('emailed')} new`);
  if (problems.length > 0) throw new Error(problems.join('; '));

  // A renamed activity would otherwise look exactly like one that is always full.
  const seen = new Set(timetable.activities.map((a) => normaliseName(a.Actividad)));
  const missing = watched.filter((w) => !seen.has(normaliseName(w)));
  if (missing.length === 0) return null;
  const warning = `not on the timetable at all (renamed?): ${missing.join(', ')}`;
  ctx.log(warning, 'warn');
  return warning;
}
