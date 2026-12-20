// data/status.json: what this workflow last saw and did, rewritten on every check. Two readers:
//  1. this file itself, which sends one push after checks have gone wrong for an hour (the
//     run-end push is off, as it would be one every five minutes)
//  2. a daily scheduled check outside this repo, which compares it with the club's website. That catches what
//     this code cannot see from inside: not running at all, or running and being wrong.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeJsonFile } from '../../engine/fsjson.js';
import { push } from '../../core/notifier.js';
import type { JobContext } from '../../engine/index.js';
import { londonNow } from './club.js';
import { padelConfig } from './config.js';

/** What the last readable timetable said. Kept, with its own time, when a later check fails. */
export interface Snapshot {
  at: string;
  weeksRead: number;
  activitiesRead: number;
  watching: readonly string[];
  events: { name: string; date: string; start: string; free: number; outcome: string }[];
}

export interface Status {
  lastCheckAt: string;
  lastGoodCheckAt: string | null;
  /** What is wrong now, since when, and whether the owner has had the push about it. */
  problem: { what: string; since: string; told: boolean } | null;
  snapshot: Snapshot | null;
  recentEmails: { at: string; event: string }[];
  recentProblems: { at: string; what: string }[];
  /** Attempts per London day. A full day is about 288. */
  days: Record<string, { good: number; bad: number }>;
}

const KEEP = 30;
const KEEP_DAYS = 14;

export function readStatus(): Status | null {
  if (!existsSync(padelConfig.statusFile)) return null;
  try {
    return JSON.parse(readFileSync(padelConfig.statusFile, 'utf8')) as Status;
  } catch {
    return null; // unreadable: start afresh, it holds nothing that can't be rebuilt
  }
}

export interface CheckOutcome { problem: string | null; snapshot: Snapshot | null; emailed: string[] }

export async function recordCheck(ctx: JobContext, o: CheckOutcome, now: Date, pushFn: typeof push = push): Promise<void> {
  const before = readStatus();
  const at = now.toISOString();
  const day = londonNow(now).date;
  const days = { ...before?.days };
  const count = days[day] ?? { good: 0, bad: 0 };
  days[day] = o.problem ? { ...count, bad: count.bad + 1 } : { ...count, good: count.good + 1 };
  for (const d of Object.keys(days).sort().slice(0, -KEEP_DAYS)) delete days[d];

  const problem = o.problem
    ? { what: o.problem, since: before?.problem?.since ?? at, told: before?.problem?.told ?? false }
    : null;
  if (problem && !problem.told && now.getTime() - Date.parse(problem.since) >= padelConfig.unhealthyAfterMs) {
    const res = await pushFn('Padel alerts need a look', `Not working properly for over an hour: ${problem.what}`, { job: 'padel-alerts', priority: 'high', tags: 'warning' });
    problem.told = res.ok;
    ctx.log(res.ok ? 'told the owner that the check has been failing' : `could not send the heads-up: ${res.error}`, 'warn');
  }

  const status: Status = {
    lastCheckAt: at,
    lastGoodCheckAt: o.problem ? before?.lastGoodCheckAt ?? null : at,
    problem,
    snapshot: o.snapshot ?? before?.snapshot ?? null,
    recentEmails: [...(before?.recentEmails ?? []), ...o.emailed.map((event) => ({ at, event }))].slice(-KEEP),
    recentProblems: [...(before?.recentProblems ?? []), ...(o.problem ? [{ at, what: o.problem }] : [])].slice(-KEEP),
    days,
  };
  mkdirSync(dirname(padelConfig.statusFile), { recursive: true });
  writeJsonFile(padelConfig.statusFile, status);
}
