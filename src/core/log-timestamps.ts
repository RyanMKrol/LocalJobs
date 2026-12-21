/**
 * Puts the time (UTC) in front of everything this process prints with `console`.
 *
 * Imported for its side effect by the daemon ONLY, as its first import, so that
 * `data/daemon.out.log` and `daemon.err.log` say when each line was written. Never
 * import it in a job's child process: a child talks to the daemon in JSON lines on
 * stdout. An error Node itself prints (a definition that stops the daemon from
 * loading) does not go through `console` and has no time.
 */
import { format } from 'node:util';

type Print = (...args: unknown[]) => void;

/** Wrap a console method so each call is printed as one message with the time in front. */
export function withTimestamp(print: Print, now: () => Date = () => new Date()): Print {
  return (...args) => print('%s', `${now().toISOString()} ${format(...args)}`);
}

for (const method of ['log', 'info', 'warn', 'error'] as const) {
  console[method] = withTimestamp(console[method].bind(console));
}
