import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

export const spotifyPlaysConfig = {
  /** Polling health and what the owner has already been told. Not under data/out, so a reset keeps it. */
  statusFile: resolve(dataDir, 'status.json'),
  /** Send a push when the login has this long left. */
  loginWarningMs: 14 * 86_400_000,
  /** Albums looked up per poll, 20 to a request. Only new ones need it, so this is the backlog after a gap. */
  albumsPerPoll: 100,
};
