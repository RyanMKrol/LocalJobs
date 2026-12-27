import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveWorkflowDataDir } from '../../config.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolveWorkflowDataDir(resolve(here, 'data'));

/** Paths and the library section. The Plex and TMDB settings live in the shared client. */
export const collectionCheckConfig = {
  libraryOut: resolve(dataDir, 'out', 'library.json'),
  suggestionsOut: resolve(dataDir, 'out', 'suggestions.json'),
  reportOut: resolve(dataDir, 'out', 'reports', 'collection-check.md'),
  movieSection: process.env.PLEX_MOVIE_SECTION ?? '4',
};
