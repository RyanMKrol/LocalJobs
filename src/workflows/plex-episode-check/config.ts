import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

/** Plex, the TV section, the path map and the file-age guard are plex-rename's own settings (see its config.ts). */
export const episodeCheckConfig = {
  dataDir,
  reportOut: resolve(dataDir, 'out', 'report.md'),
  /** One JSON file per corrected season: the undo record. Outside `out` on purpose, so "Clear output data" can't reach it. */
  correctionsDir: resolve(dataDir, 'corrections'),
  /** The off switch. Unset or 0: report what would be corrected, change nothing. */
  correctEnabled: process.env.PLEX_EPISODE_CORRECT_ENABLED === '1',
  /** How many seasons one run may correct. */
  maxSeasonsPerRun: Number(process.env.PLEX_EPISODE_CORRECT_MAX_SEASONS ?? '3'),
  /** One folder per show given another episode order: the undo record and its posters. Outside `out`, like the corrections. */
  ordersDir: resolve(dataDir, 'orders'),
  /** On unless set to 0: a show whose files certainly follow another TMDB order is switched to it. */
  orderEnabled: process.env.PLEX_EPISODE_ORDER_ENABLED !== '0',
  /** How many shows one run may switch. */
  maxOrdersPerRun: Number(process.env.PLEX_EPISODE_ORDER_MAX_SHOWS ?? '5'),
  /** How long to wait for Plex to show a switched show's titles before putting the old order back. */
  orderTimeoutMs: 10 * 60_000,
  orderPollMs: 10_000,
  /** How long to wait for Plex to show the corrected files before saying it has not. */
  confirmTimeoutMs: 20 * 60_000,
  confirmPollMs: 30_000,
};
