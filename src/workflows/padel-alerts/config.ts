import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

/**
 * THE ALLOWLIST: the activities to email about. Use the exact name shown on the club's
 * activities page (capitals and spaces at the ends don't matter). An edit here is picked up by the next
 * check; the daemon does not need a restart.
 */
export const WATCHED_ACTIVITIES: readonly string[] = [
  'PadelConnect Beginners',
  'Train and Play Yellow',
];

export const padelConfig = {
  baseUrl: 'https://stratfordpadelclub.matchpoint.com.es',
  /** The club's id in its own booking system. */
  centreId: '2',
  /** Places go on sale at this London time, this many days before the session. */
  onSaleDaysAhead: 41,
  onSaleTime: '08:00',
  requestTimeoutMs: 20_000,
  /** How long checks must keep going wrong before one push says so. */
  unhealthyAfterMs: 60 * 60_000,
  statusFile: join(dataDir, 'status.json'),
};

/** Read when needed, so a missing value fails the stage with a clear message and not at load. */
export function emailSettings(env: NodeJS.ProcessEnv = process.env): { user: string; password: string; to: string } {
  const user = env.PADEL_ALERTS_GMAIL_USER?.trim();
  // Google shows app passwords in groups of four; the spaces are not part of it.
  const password = env.PADEL_ALERTS_GMAIL_APP_PASSWORD?.replace(/\s/g, '');
  if (!user || !password) {
    throw new Error('Email is not set up: add PADEL_ALERTS_GMAIL_USER and PADEL_ALERTS_GMAIL_APP_PASSWORD to .env');
  }
  return { user, password, to: env.PADEL_ALERTS_TO?.trim() || user };
}
