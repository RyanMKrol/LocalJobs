import { defineStage } from '../../../engine/index.js';
import { showOrders } from '../contracts.js';
import { runOrder } from './order.js';

export default defineStage({
  name: 'plex-episode-check-order',
  description:
    'Finds the shows whose files follow another TMDB episode order than the one Plex uses, and switches them. TMDB ' +
    'keeps several orders for many shows (as broadcast, DVD, by season), and Plex can be told per show which one to ' +
    'number by. A show is only looked at when the usual list gets one of its files wrong. It is switched when one ' +
    'other order fits every file, and every episode that would change is proven by the title its file arrived with. ' +
    'No file is touched: it is one setting in Plex. Before switching, the old setting and every poster of the show ' +
    'are saved. Afterwards it waits until Plex shows every title the order promises and puts back any poster Plex ' +
    'replaced. If the titles do not come, the old setting goes back. At most PLEX_EPISODE_ORDER_MAX_SHOWS shows a run ' +
    '(default 5), and PLEX_EPISODE_ORDER_ENABLED=0 turns switching off. A show with watched marks on an episode that ' +
    'would change, or without titles to prove it, is left for a person, who can say yes, or undo a switch, with scripts/plex-episode-order.ts.',
  timeoutMs: 2 * 3_600_000,
  maxRetries: 1,
  outputs: { orders: { artifact: showOrders } },
  async run(ctx) {
    await runOrder(ctx);
  },
});
