// A very small mail sender: one plain-text message through Gmail, using an app password.
// Written by hand so this workflow adds no dependency.
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { PadelEvent } from './club.js';

export interface Mail { subject: string; text: string }
export type SendMail = (mail: Mail) => Promise<void>;

const places = (n: number): string => `${n} place${n === 1 ? '' : 's'}`;

function prettyDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
    .format(new Date(`${iso}T12:00:00Z`)).replace(',', '');
}

export function buildMail(ev: PadelEvent): Mail {
  const when = `${prettyDate(ev.date)}, ${ev.start} to ${ev.end}`;
  const open = ev.courts.filter((c) => c.free > 0);
  return {
    subject: `[Padel alert] ${ev.name}, ${prettyDate(ev.date)} ${ev.start} (${places(ev.free)})`,
    text: [
      `${ev.name} has ${places(ev.free)} free.`,
      '',
      when,
      '',
      ...open.flatMap((c) => [`${c.court}: ${c.free} of ${c.total} free`, c.url, '']),
      'This is the only email you will get about this session.',
    ].join('\n'),
  };
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

export function buildMessage(mail: Mail, from: string, to: string, now: Date): string {
  const subject = mail.subject.replace(/[\r\n]+/g, ' ');
  // Non-ASCII subjects go out as encoded words of at most 75 characters each.
  const encoded = /^[\x20-\x7e]*$/.test(subject)
    ? subject
    : (subject.match(/.{1,14}/gu) ?? []).map((p) => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
  return [
    `From: Padel alerts <${from}>`,
    `To: <${to}>`,
    `Subject: ${encoded}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(mail.text).replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

export interface SmtpOptions {
  user: string;
  password: string;
  to: string;
  timeoutMs?: number;
  /** Opens the connection (tests use a local one). */
  connect?: () => Socket;
}

/** Send one message. Resolves only when the server has accepted it. */
export async function sendViaSmtp(mail: Mail, o: SmtpOptions): Promise<void> {
  const socket = o.connect ? o.connect() : tlsConnect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
  let failed: Error | null = null;
  let buffer = '';
  const replies: string[] = [];
  let wake: () => void = () => {};
  const fail = (e: Error): void => { failed ??= e; wake(); };

  socket.setEncoding('utf8');
  socket.setTimeout(o.timeoutMs ?? 20_000, () => fail(new Error('the mail server stopped answering')));
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('the mail server closed the connection')));
  socket.on('data', (chunk) => {
    buffer += String(chunk);
    // A reply ends at the first line with a space after the code ("250-" lines continue it).
    for (let m = /^\d{3} .*\r?\n/m.exec(buffer); m; m = /^\d{3} .*\r?\n/m.exec(buffer)) {
      replies.push(m[0].trim());
      buffer = buffer.slice(m.index + m[0].length);
    }
    wake();
  });

  const expect = async (code: string, step: string): Promise<void> => {
    while (replies.length === 0) {
      if (failed) throw failed;
      await new Promise<void>((r) => { wake = r; });
    }
    const reply = replies.shift()!;
    if (!reply.startsWith(code)) throw new Error(`email failed at ${step}: ${reply}`);
  };
  const say = async (line: string, code: string, step: string): Promise<void> => {
    socket.write(`${line}\r\n`);
    await expect(code, step);
  };

  try {
    await expect('220', 'connect');
    await say('EHLO localhost', '250', 'hello');
    await say(`AUTH PLAIN ${b64(`\0${o.user}\0${o.password}`)}`, '235', 'sign-in (check the app password)');
    await say(`MAIL FROM:<${o.user}>`, '250', 'sender');
    await say(`RCPT TO:<${o.to}>`, '250', 'recipient');
    await say('DATA', '354', 'message start');
    // The body is base64, so no line can start with the dot that ends a message.
    await say(`${buildMessage(mail, o.user, o.to, new Date())}\r\n.`, '250', 'message');
    socket.write('QUIT\r\n');
  } finally {
    socket.end();
    socket.destroySoon();
  }
}
