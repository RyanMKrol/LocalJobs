// No live club site and no real email: the timetable comes from an injected fetch (shapes copied
// from the real site on 20 Dec 2026), and mail goes to a capture function or a local fake server.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createServer, connect, type AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { isWorkItemDone } from '../../../db/store.js';
import type { JobContext } from '../../../core/types.js';
import { makeTestContext } from '../../../engine/testing/context.js';
import { groupEvents, isBookable, londonNow, type RawActivity } from '../club.js';
import { emailSettings, padelConfig } from '../config.js';
import { buildMail, buildMessage, sendViaSmtp, type Mail } from '../email.js';
import { readStatus } from '../status.js';
import job from './check.job.js';
import { CHECK_JOB, runCheck, type CheckOptions, type CheckResult } from './check.js';

const ctx: JobContext = { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const NOW = new Date('2026-12-20T14:30:00Z');

function act(name: string, d: string, start: string, end: string, court: string, taken: number, total = 4): RawActivity {
  return {
    Actividad: name, StrHoraInicio: start, StrHoraFin: end, Espacio: court, PlazasReservadas: taken, PlazasTotales: total,
    Link: `/actbooking/info.aspx?bid=${court.length}${d}&progid=x&d=${d}&return_url=~/actbooking/weekgrid.aspx`,
  };
}
const PCB = 'PadelConnect Beginners';
const TPY = 'Train and Play Yellow';

const JAN: RawActivity[] = [
  act(PCB, '03-01-2027', '13:00', '15:00', 'Court 2: Joma Padel', 4),
  act(TPY, '13-01-2027', '14:00', '16:00', 'Court 1', 3),
  act(PCB, '24-01-2027', '11:00', '13:00', 'Court 7: London Independent Hospital', 0),
  act(PCB, '24-01-2027', '11:00', '13:00', 'Court 5', 2),
  act('PadelConnect Improvers', '24-01-2027', '11:00', '13:00', 'Court 1', 0),
  act('Train and Play Blue ', '20-01-2027', '11:00', '13:00', 'Court 1', 0),
  act(PCB, '31-01-2027', '11:00', '13:00', 'Court 5', 0), // 42 days ahead: shown, not on sale
];
const WEEKS = [
  { NumeroSemana: 51, Anyo: 2026, StrFechaInicioSemana: '14/12/2026', StrFechaFinSemana: '20/12/2026' },
  { NumeroSemana: 4, Anyo: 2027, StrFechaInicioSemana: '25/01/2027', StrFechaFinSemana: '31/01/2027' },
];

function site(activities: RawActivity[], opts: { brokenWeek?: string; down?: boolean } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (opts.down) return new Response('nope', { status: 503 });
    if (String(url).endsWith('ObtenerSemanas')) return Response.json({ d: WEEKS });
    const week = JSON.parse(String(init?.body))['tiraSemanaAño'];
    if (week === opts.brokenWeek) return Response.json({ d: null });
    return Response.json({ d: week === '4,2027' ? activities : [] });
  }) as typeof fetch;
}

async function go(o: Partial<CheckOptions> & { fetchFn: typeof fetch }): Promise<{ mails: Mail[]; result: CheckResult | null; pushes: string[]; error: string | null }> {
  const mails: Mail[] = [];
  const pushes: string[] = [];
  let result: CheckResult | null = null;
  let error: string | null = null;
  await runCheck(ctx, {
    now: NOW, watched: [PCB, TPY], sendMail: async (m) => { mails.push(m); },
    push: (async (t: string, b: string) => { pushes.push(`${t}: ${b}`); return { ok: true }; }) as CheckOptions['push'],
    report: (r) => { result = r; }, ...o,
  }).catch((e: Error) => { error = e.message; });
  return { mails, result, pushes, error };
}

test('a failure on a brand-new install, with no data folder yet, reports the real problem', async () => {
  rmSync(dirname(padelConfig.statusFile), { recursive: true, force: true });
  assert.match((await go({ fetchFn: site([], { down: true }) })).error ?? '', /HTTP 503/);
  await go({ fetchFn: site([]) });
});

test('a failed email leaves the event to be tried again', async () => {
  const r = await go({ fetchFn: site(JAN), sendMail: async () => { throw new Error('mail down'); } });
  assert.match(r.error ?? '', /mail down/);
  assert.equal(isWorkItemDone(CHECK_JOB, '2027-01-24|11:00|padelconnect beginners', 1), false);
});

test('one email per event, courts grouped, other activities left out', async () => {
  const r = await go({ fetchFn: site(JAN) });
  assert.equal(r.error, null);
  assert.deepEqual(r.mails.map((m) => m.subject), [
    '[Padel alert] Train and Play Yellow, Wed 13 Jan 14:00 (1 place)',
    '[Padel alert] PadelConnect Beginners, Sun 24 Jan 11:00 (6 places)',
  ]);
  assert.match(r.mails[1].text, /Court 5: 2 of 4 free\nhttps:\/\/stratfordpadelclub\.matchpoint\.com\.es\/actbooking\/info\.aspx\?bid=/);
  assert.match(r.mails[1].text, /Court 7: 4 of 4 free/);
  assert.doesNotMatch(r.mails[1].text, /return_url|Hospital/);
  assert.deepEqual(r.result!.events.map((e) => e.outcome), ['full', 'emailed', 'emailed', 'not bookable']);
});

test('the same event is never emailed twice, even after filling up and reopening', async () => {
  assert.equal((await go({ fetchFn: site(JAN) })).mails.length, 0, 'next poll');
  const full = JAN.map((a) => ({ ...a, PlazasReservadas: 4 }));
  assert.equal((await go({ fetchFn: site(full) })).mails.length, 0, 'full');
  assert.equal((await go({ fetchFn: site(JAN) })).mails.length, 0, 'reopened');
});

test('a full event is emailed the first time a place opens', async () => {
  const opened = JAN.map((a) => (a.Link.includes('d=03-01-2027') ? { ...a, PlazasReservadas: 3 } : a));
  assert.deepEqual((await go({ fetchFn: site(opened) })).mails.map((m) => m.subject), ['[Padel alert] PadelConnect Beginners, Sun 3 Jan 13:00 (1 place)']);
});

test('an event is emailed at 08:00 on the day it goes on sale, not before', async () => {
  assert.equal((await go({ fetchFn: site(JAN), now: new Date('2026-12-21T07:56:00Z') })).mails.length, 0);
  assert.deepEqual((await go({ fetchFn: site(JAN), now: new Date('2026-12-21T08:01:00Z') })).mails.map((m) => m.subject), ['[Padel alert] PadelConnect Beginners, Sun 31 Jan 11:00 (4 places)']);
});

test('bookable window: London time through the clock change, and not once started', () => {
  assert.equal(isBookable('2026-12-20', '14:30', new Date('2026-12-20T14:29:00Z')), true);
  assert.equal(isBookable('2026-12-20', '14:30', NOW), false, 'started');
  // In summer 08:00 in London is 07:00 UTC.
  assert.deepEqual(londonNow(new Date('2027-06-01T07:00:00Z')), { date: '2027-06-01', time: '08:00' });
  assert.equal(isBookable('2027-07-12', '11:00', new Date('2027-06-01T06:59:00Z')), false);
  assert.equal(isBookable('2027-07-12', '11:00', new Date('2027-06-01T07:00:00Z')), true);
  assert.deepEqual(londonNow(new Date('2027-01-01T00:00:00Z')), { date: '2027-01-01', time: '00:00' });
});

test('names match whatever the capitals and stray spaces', () => {
  assert.equal(groupEvents([act(' Train and  play YELLOW ', '13-01-2027', '14:00', '16:00', 'Court 1', 3)], [TPY]).length, 1);
});

test('one unreadable week does not hold back alerts from the others, but the run fails', async () => {
  const extra = [...JAN, act(TPY, '19-01-2027', '15:00', '17:00', 'Court 2', 3)];
  const r = await go({ fetchFn: site(extra, { brokenWeek: '51,2026' }) });
  assert.equal(r.mails.length, 1);
  assert.match(r.error ?? '', /14\/12\/2026.*site may have changed/);
  await go({ fetchFn: site(JAN) }); // healthy again
});

test('an hour of failures sends one push, and recovery resets it', async () => {
  const at = (min: number): Date => new Date(NOW.getTime() + min * 60_000);
  const down = site([], { down: true });
  assert.equal((await go({ fetchFn: down, now: at(0) })).pushes.length, 0);
  assert.equal((await go({ fetchFn: down, now: at(55) })).pushes.length, 0);
  assert.match((await go({ fetchFn: down, now: at(60) })).pushes[0], /HTTP 503/);
  assert.equal((await go({ fetchFn: down, now: at(65) })).pushes.length, 0, 'told once');
  await go({ fetchFn: site(JAN), now: at(70) });
  assert.equal((await go({ fetchFn: down, now: at(75) })).pushes.length, 0, 'clock restarted');
  await go({ fetchFn: site(JAN), now: at(80) });
});

test('a watched activity that vanishes from the timetable is noticed without failing the run', async () => {
  const later = new Date(NOW.getTime() + 61 * 60_000);
  const gone = JAN.filter((a) => a.Actividad !== TPY);
  assert.equal((await go({ fetchFn: site(gone) })).error, null);
  assert.match((await go({ fetchFn: site(gone), now: later })).pushes[0], /renamed\?\): Train and Play Yellow/);
});

test('the status file says what was seen, what was sent, and keeps the last good reading through a failure', async () => {
  rmSync(dirname(padelConfig.statusFile), { recursive: true, force: true });
  const fresh = act(TPY, '15-01-2027', '16:00', '18:00', 'Court 6', 2);
  await go({ fetchFn: site([...JAN, fresh]) });
  const good = readStatus()!;
  assert.equal(good.problem, null);
  assert.equal(good.lastGoodCheckAt, NOW.toISOString());
  assert.deepEqual(good.recentEmails.map((e) => e.event), ['Train and Play Yellow, 2027-01-15 16:00']);
  assert.deepEqual(good.snapshot!.events.find((e) => e.date === '2027-01-31'), { name: PCB, date: '2027-01-31', start: '11:00', free: 4, outcome: 'not bookable' });

  const later = new Date(NOW.getTime() + 300_000);
  await go({ fetchFn: site([], { down: true }), now: later });
  const bad = readStatus()!;
  assert.equal(bad.lastCheckAt, later.toISOString());
  assert.equal(bad.lastGoodCheckAt, NOW.toISOString());
  assert.match(bad.problem!.what, /HTTP 503/);
  assert.equal(bad.snapshot!.at, NOW.toISOString(), 'the last reading is kept, with its own time');
  assert.deepEqual(bad.days, { '2026-12-20': { good: 1, bad: 1 } });

  for (let i = 1; i <= 20; i++) await go({ fetchFn: site([], { down: true }), now: new Date(NOW.getTime() + i * 86_400_000) });
  assert.equal(Object.keys(readStatus()!.days).length, 14, 'old days are dropped');
});

test('missing email settings give a clear error', () => {
  assert.throws(() => emailSettings({}), /Email is not set up/);
  assert.deepEqual(emailSettings({ PADEL_ALERTS_GMAIL_USER: 'a@b.c', PADEL_ALERTS_GMAIL_APP_PASSWORD: 'ab cd' }), { user: 'a@b.c', password: 'abcd', to: 'a@b.c' });
});

test('the stage commits its result through the engine contract', () => {
  const t = makeTestContext(job);
  t.ctx.output('result').write({ checkedAt: NOW.toISOString(), weeksRead: 7, events: [] });
  assert.equal(t.outputs.result.check.ok, true);
  assert.throws(() => makeTestContext(job).ctx.output('result').write({ checkedAt: '', weeksRead: 0, events: [] }));
});

/** A mail server that speaks just enough SMTP, and records what it was told. */
async function withServer(authReply: string, fn: (port: number, got: string[]) => Promise<void>): Promise<void> {
  const got: string[] = [];
  const server = createServer((s) => {
    let inData = false;
    let buf = '';
    s.on('error', () => {});
    s.write('220 ready\r\n');
    s.on('data', (c) => {
      buf += c;
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        got.push(line);
        if (inData) { if (line === '.') { inData = false; s.write('250 queued\r\n'); } continue; }
        if (line.startsWith('EHLO')) { s.write('250-fake\r\n250-AUTH PL'); setTimeout(() => s.write('AIN\r\n250 OK\r\n'), 5); }
        else if (line.startsWith('AUTH')) s.write(`${authReply}\r\n`);
        else if (line === 'DATA') { inData = true; s.write('354 go\r\n'); }
        else if (line === 'QUIT') s.end('221 bye\r\n');
        else s.write('250 OK\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { await fn((server.address() as AddressInfo).port, got); } finally { server.close(); }
}

const MAIL = buildMail(groupEvents([act(PCB, '24-01-2027', '11:00', '13:00', 'Court 5', 2)], [PCB])[0]);

test('smtp: a message is signed in, sent and readable', async () => {
  await withServer('235 ok', async (port, got) => {
    await sendViaSmtp(MAIL, { user: 'me@example.com', password: 'pw', to: 'you@example.com', connect: () => connect(port, '127.0.0.1') });
    assert.ok(got.includes(`AUTH PLAIN ${Buffer.from('\0me@example.com\0pw').toString('base64')}`));
    assert.ok(got.includes('RCPT TO:<you@example.com>'));
    const body = got.slice(got.indexOf('', got.indexOf('DATA')) + 1, got.indexOf('.')).join('');
    assert.equal(Buffer.from(body, 'base64').toString('utf8'), MAIL.text);
  });
});

test('smtp: a refused sign-in, a silent server and no server all reject', async () => {
  const opts = { user: 'a@b.c', password: 'pw', to: 'a@b.c' };
  await withServer('535 no', async (port) => {
    await assert.rejects(sendViaSmtp(MAIL, { ...opts, connect: () => connect(port, '127.0.0.1') }), /app password.*535/);
  });
  const silent = createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  const { port } = silent.address() as AddressInfo;
  await assert.rejects(sendViaSmtp(MAIL, { ...opts, timeoutMs: 50, connect: () => connect(port, '127.0.0.1') }), /stopped answering/);
  silent.close();
  await assert.rejects(sendViaSmtp(MAIL, { ...opts, connect: () => connect(port, '127.0.0.1') }));
});

test('a subject cannot smuggle in a header, and non-English names survive', () => {
  const m = buildMessage({ subject: 'Pádel\r\nBcc: x@y.z', text: 'hi' }, 'a@b.c', 'a@b.c', NOW);
  assert.doesNotMatch(m, /^Bcc:/m);
  const words = [...m.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map((x) => Buffer.from(x[1], 'base64').toString('utf8'));
  assert.equal(words.join(''), 'Pádel Bcc: x@y.z');
});
