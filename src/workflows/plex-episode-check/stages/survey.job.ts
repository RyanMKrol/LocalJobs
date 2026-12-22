import { defineStage } from '../../../engine/index.js';
import { doubtfulSeasons, showOrders } from '../contracts.js';
import { runSurvey } from './survey.js';

export default defineStage({
  name: 'plex-episode-check-survey',
  description:
    'Reads every TV episode from Plex (live) and every season\'s episode list from TMDB, and finds the seasons ' +
    'whose files don\'t agree with what Plex says they are, using plex-rename\'s identity check on the name each ' +
    'file first arrived with and on its running time. For each such season it then tries to work out the right ' +
    'numbers. It only accepts an answer when every file in the season has a title that matches one TMDB episode, ' +
    'a length that agrees, and a number no other file wants, when no episode Plex shows today would be lost, and ' +
    'when the corrected season passes the same check that raised the alarm. A season somebody has started ' +
    'watching, or whose files were corrected before, is left for a person, and so is a show that another episode ' +
    'order may fit better. A show with an order of its own is compared with that order. Read-only: nothing on disk or in Plex ' +
    'is changed. Records one ledger row per doubtful season.',
  timeoutMs: 3_600_000,
  maxRetries: 2,
  inputs: { orders: { artifact: showOrders } },
  outputs: { seasons: { artifact: doubtfulSeasons } },
  async run(ctx) {
    await runSurvey(ctx);
  },
});
