import { defineStage, fromChecks, inlineArtifact } from '../../../engine/index.js';
import { runCheck, type CheckResult } from './check.js';

const checkResult = inlineArtifact<CheckResult>({
  key: 'padel-check',
  description: 'Every watched padel event on the club timetable, and what this check did about it.',
  check: (v) => fromChecks([
    { label: 'lists the events it found', ok: Array.isArray(v?.events), actual: `${v?.events?.length} event(s)` },
    { label: 'read at least one week', ok: v?.weeksRead > 0, actual: `${v?.weeksRead} week(s)` },
  ]),
  summary: (v) => `${v.events.length} event(s), ${v.events.filter((e) => e.outcome === 'emailed').length} emailed`,
  items: (v) => v.events.map((e) => ({
    id: e.key,
    title: `${e.name}, ${e.date} ${e.start}`,
    fields: [{ label: 'Free places', value: String(e.free) }, { label: 'Outcome', value: e.outcome }],
  })),
});

export default defineStage({
  name: 'padel-alerts-check',
  description:
    'Reads the padel club\'s public activities timetable (no login, one request per week, about seven in all), picks out ' +
    'the activities on the allowlist in config.ts, and emails the owner about each one that has a free place and is on ' +
    'sale. The courts of one session are grouped, so a social on three courts is one event and one email. Places show as ' +
    'free before they go on sale, so a session only counts from 08:00 London time 41 days before its date, until it ' +
    'starts. The ledger is a log of events already emailed about: a row is written only once the mail server has accepted ' +
    'the message, and an event with a row is never emailed about again. It never signs in or books anything. If checks ' +
    'keep going wrong for an hour, it sends one push to say so.',
  timeoutMs: 240_000,
  maxRetries: 1,
  outputs: { result: { artifact: checkResult } },
  async run(ctx) {
    await runCheck(ctx, { report: (r) => ctx.output('result').write(r) });
  },
});
