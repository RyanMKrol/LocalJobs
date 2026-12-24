import { defineStage } from '../../../engine/index.js';
import { correctedSeasons, doubtfulSeasons, showOrders } from '../contracts.js';
import { runCorrect } from './correct.js';

export default defineStage({
  name: 'plex-episode-check-correct',
  description:
    'Corrects the episode numbers of the seasons the survey is certain about, and ships DISABLED: until ' +
    'PLEX_EPISODE_CORRECT_ENABLED=1 it only reports what it would do. When enabled it takes at most ' +
    'PLEX_EPISODE_CORRECT_MAX_SEASONS seasons a run (default 3). For each it checks again that every file in the ' +
    'season is on disk at the size Plex gives, that nothing in the folder was changed within the ' +
    'still-downloading window and that no file has empty stretches (an unfinished download), saves ' +
    'the full list of renames as an undo record, saves the original names, and then renames the files and their ' +
    'subtitles inside their own folder, one atomic rename at a time. It is the whole season or nothing: if one ' +
    'rename fails, the ones before it are reversed. No bytes are copied, nothing is overwritten and nothing is ' +
    'deleted. It then asks Plex to rescan the folder and waits until Plex shows the new numbers. A season left ' +
    'half done by a crash is put back before anything else. At the end it writes a report and announces, once, ' +
    'which shows got another episode order, what it corrected and what newly needs a person. Undo with scripts/plex-episode-check-undo.ts.',
  timeoutMs: 2 * 3_600_000,
  maxRetries: 1,
  inputs: { seasons: { artifact: doubtfulSeasons }, orders: { artifact: showOrders } },
  outputs: { corrected: { artifact: correctedSeasons } },
  async run(ctx) {
    await runCorrect(ctx);
  },
});
