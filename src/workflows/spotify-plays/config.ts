import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

export const spotifyPlaysConfig = {
  /** Polling health and what the owner has already been told. Not under data/out, so a reset keeps it. */
  statusFile: resolve(dataDir, 'status.json'),
  /** Send a push once polling has failed for this long. One bad hour loses nothing. */
  tellAfterMs: 3 * 3_600_000,
  /** Send a push when the login has this long left. */
  loginWarningMs: 14 * 86_400_000,
};
