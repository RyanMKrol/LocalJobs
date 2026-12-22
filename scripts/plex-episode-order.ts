// The episode order of a show in Plex, by hand: say yes to a show plex-episode-check was not certain about,
// or put a switched one back. Manual, never scheduled. Same steps as the weekly job: the old setting and every
// poster are saved first, posters Plex drops are put back, and if the titles don't come the old order returns.
//
//   npx tsx scripts/plex-episode-order.ts                             lists the suggestions, and what was switched
//   npx tsx scripts/plex-episode-order.ts switch "Dandadan"           shows what would change
//   npx tsx scripts/plex-episode-order.ts switch "Dandadan" --apply   switches it (a minute or two)
//   npx tsx scripts/plex-episode-order.ts undo "Dandadan"             shows what it would put back
//   npx tsx scripts/plex-episode-order.ts undo "Dandadan" --apply     puts it back
//
// Watched marks belong to the episode, not the file, so after a switch they can be on another episode or gone.
// An undone show is never switched automatically again: the next check lists it as needing a person.
import 'dotenv/config';
import { ledgerSuccessRows } from '../src/workflows/plex-rename/stages/ledger.js';
import { fetchEpisodeOrder, plexOrderValue } from '../src/workflows/plex-rename/catalogue.js';
import { episodeCheckConfig } from '../src/workflows/plex-episode-check/config.js';
import type { OrderDetail } from '../src/workflows/plex-episode-check/contracts.js';
import { JOB_NAME } from '../src/workflows/plex-episode-check/stages/order.js';
import { expectedFiles, liveOrderPlex as plex, orderRecordDir, putOrderBack, readOrderRecords, switchOrder } from '../src/workflows/plex-episode-check/switching.js';

const [action, wanted] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const apply = process.argv.includes('--apply');
const timing = { timeoutMs: episodeCheckConfig.orderTimeoutMs, pollMs: episodeCheckConfig.orderPollMs };
const say = (m: string) => console.log(m);
const records = readOrderRecords(episodeCheckConfig.ordersDir);
const is = (name: string) => name.toLowerCase() === (wanted ?? '').toLowerCase();

if (!action) {
  const open = ledgerSuccessRows(JOB_NAME).map((r) => r.detail as OrderDetail).filter((d) => d.verdict !== 'switched');
  say(open.length === 0 ? 'No suggestions.' : `Suggestions:\n${open.map((d) => `  ${d.name}: "${d.order}", ${d.changed} of ${d.files} file(s)${d.problems.map((p) => `\n      ${p}`).join('')}`).join('\n')}`);
  say(records.length === 0 ? '\nNo show was switched yet.' : `\nSwitched:\n${records.map((r) => `  ${r.record.show}: "${r.record.orderName}", ${r.record.at.slice(0, 10)}, ${r.record.status}`).join('\n')}`);
} else if (action === 'switch' && wanted) {
  const row = ledgerSuccessRows(JOB_NAME).find((r) => { const d = r.detail as OrderDetail; return d.verdict !== 'switched' && is(d.name); });
  if (!row) throw new Error(`There is no suggestion for "${wanted}". Run this without anything after it for the list.`);
  const d = row.detail as OrderDetail;
  const order = await fetchEpisodeOrder(d.value.slice(plexOrderValue('').length), await plex.language(row.itemKey));
  const leaves = await plex.leaves(row.itemKey);
  const { expected, left } = expectedFiles(leaves, order);
  const before = await plex.ordering(row.itemKey);
  say(`${d.name}: "${order.name}"`);
  for (const x of expected) for (const e of x.episodes) say(`  s${e.season}e${e.episode}  ${leaves.find((l) => l.parentIndex === e.season && l.index === e.episode)?.title}  →  ${e.title}`);
  for (const f of left) say(`  not in this order, so it will have no title: ${f}`);
  const watched = leaves.filter((l) => l.viewCount || l.viewOffset).length;
  if (watched > 0) say(`  ${watched} episode(s) have a watched mark or a resume point. Note them down first.`);
  if (!apply) say('\nNothing changed. Add --apply to switch it.');
  else {
    const at = new Date();
    const why = await switchOrder(plex, orderRecordDir(episodeCheckConfig.ordersDir, d.name, at), { name: d.name, key: row.itemKey, before, after: d.value, orderName: d.order, expected }, at, timing, say);
    say(why === null ? `\n${d.name} is on its new order.` : `\nIt did not work and was put back: ${why}`);
    if (why !== null) process.exitCode = 1;
  }
} else if (action === 'undo' && wanted) {
  const found = records.reverse().find((r) => is(r.record.show) && (r.record.status === 'done' || r.record.status === 'started'));
  if (!found) throw new Error(`"${wanted}" was not switched, or is already back.`);
  const { dir, record } = found;
  if (!apply) say(`${record.show}: from "${record.orderName}" back to ${record.before || 'the library default'}, and ${record.posters.length} poster(s) checked against the saved ones.\nNothing changed. Add --apply to do it.`);
  else await putOrderBack(plex, dir, record, 'undone', timing, say);
} else throw new Error('Use: switch "<show>" [--apply], undo "<show>" [--apply], or nothing for the list.');
