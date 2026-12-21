import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

export const spotifyWatchConfig = {
  stateFile: resolve(dataDir, 'state.json'),
  /** The log is late after this long. The push comes at the next check, so about three and a half hours in. */
  lateAfterMs: 2 * 3_600_000,
};
