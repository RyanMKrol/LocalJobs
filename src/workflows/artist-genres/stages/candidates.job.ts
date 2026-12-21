import { defineStage } from '../../../engine/index.js';
import { artistGenresConfig as cfg } from '../config.js';
import { genreCandidates, newArtists } from '../contracts.js';
import { CANDIDATES_JOB, runCandidates } from './candidates.js';

export default defineStage({
  name: CANDIDATES_JOB,
  description:
    'Looks up each new artist on MusicBrainz and saves the genres its editors have given them, most voted first. The ' +
    'artist is found through the link MusicBrainz keeps to their Spotify page, which is exact. Without a link it ' +
    'searches by name, and uses the result only if exactly one artist has that name. An artist that cannot be found, or ' +
    'has no genres, is saved with an empty list. Requests are spaced to one a second, as MusicBrainz asks. Each result ' +
    'is saved before the artist is marked done.',
  timeoutMs: 1_200_000,
  maxRetries: 2,
  inputs: { artists: { artifact: newArtists } },
  outputs: { candidates: { artifact: genreCandidates, location: () => cfg.candidatesFile, cumulative: true } },
  describeItem: (d) => ({ title: String(d.name ?? ''), fields: [{ label: 'Genres', value: String(d.genres || 'none listed') }] }),
  async run(ctx) {
    await runCandidates(ctx, ctx.input('artists').read());
  },
});
