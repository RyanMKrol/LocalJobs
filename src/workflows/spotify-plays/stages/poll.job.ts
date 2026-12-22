import { defineStage, fromChecks, inlineArtifact } from '../../../engine/index.js';
import { runPoll, type PollResult } from './poll.js';

const pollResult = inlineArtifact<PollResult>({
  key: 'spotify-poll',
  description: 'What this poll read from Spotify and how much of it was new.',
  check: (v) => fromChecks([
    { label: 'counts its plays', ok: v?.read >= 0 && v?.added >= 0 && v?.added <= v?.read, actual: `${v?.read} read, ${v?.added} added` },
  ]),
  summary: (v) => (v.outcome === 'not-connected' ? 'Spotify is not connected yet' : `${v.added} new play(s), ${v.logSize} in the log${v.gap ? `; plays may be missing between ${v.gap.from} and ${v.gap.to}` : ''}`),
  items: (v) => v.newPlays.map((p) => ({
    id: `${p.playedAt} ${p.track}`, title: p.track, subtitle: p.artist,
    fields: [{ label: 'Album', value: p.album }, { label: 'Played', value: p.playedAt }],
  })),
});

export default defineStage({
  name: 'spotify-plays-poll',
  description:
    'Reads the last 50 tracks played on the owner\'s Spotify account and adds the ones not already there to the ' +
    'spotify_plays table: when it was played, the track, its artists, the album with its artists and track count, and ' +
    'the length. It then looks up, once each, the albums of the log it has not seen before: their type and whole track ' +
    'list, which artist-genres needs to tell a full listen of an album; if that fails it warns and tries again the next ' +
    'hour. A play is keyed by its time and track, so the overlap between two polls is never stored twice. It only ' +
    'reads from Spotify. Until the one-time login has been done it logs what is missing and finishes without an error. ' +
    'If nothing it read was already in the log, plays may have been missed in between: it logs a warning and sends a push ' +
    'with the times. It also sends one push if the login stops working, and one when the login has two weeks left, since ' +
    'a Spotify login lasts 180 days. The spotify-watch workflow reports any other stop.',
  timeoutMs: 300_000,
  maxRetries: 1,
  outputs: { result: { artifact: pollResult } },
  async run(ctx) {
    ctx.output('result').write(await runPoll(ctx));
  },
});
