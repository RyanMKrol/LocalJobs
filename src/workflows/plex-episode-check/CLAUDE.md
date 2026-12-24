# CLAUDE.md — src/workflows/plex-episode-check/

Once a week: is every TV file the episode Plex says it is? Where the answer is no and the right
numbers are certain, it corrects them by renaming the files inside their season folder.

**Why it exists.** Plex takes an episode from the number in the file name. TMDB and the release often
count a season differently (a double episode counted once or twice, another running order), and then
Plex shows the wrong episode. `plex-rename` spots that (`identity.ts`) and leaves the file alone, but
only for files waiting to be renamed, and it never works out the right number. This workflow does both.

Sometimes the files are right and Plex is reading the wrong list. TMDB keeps several orders for many
shows (as broadcast, DVD, by season), and Plex has a setting per show for which one to use. Those shows
are switched first, which touches no file. Example: TMDB files both parts of Inside Job as season 1, so
Plex called all of season 2 "Episode 1", "Episode 2". With the order "Parts" every title was there.

## Stages

| Stage | Depends on | Inputs | Outputs |
|---|---|---|---|
| `plex-episode-check-order` | nothing | none | `orders` (`plex-episode-check-order`) |
| `plex-episode-check-survey` | order | `orders` | `seasons` (`plex-episode-check-survey`) |
| `plex-episode-check-correct` | survey, order | `seasons`, `orders` | `corrected` (`plex-episode-check-correct`) |

All three artifacts are ledgers. `order` changes one setting in Plex and may put posters back. `survey` is read-only and re-records one row per doubtful season every run
(pruned when the read was complete). Verdicts: `correct` (with the exact renames), `person` (with the
reasons), `refresh` (the numbers are right, Plex shows an old title). `correct` is the only stage that
touches files. Sunday 05:45 (inside the quiet hours), `after` plex-rename and the poster backup and lock.

## Another episode order (`orders.ts`, `switching.ts`)

A show is compared with its other orders only when the usual list gets one of its files wrong. It is
switched when **one order fits every file, and the title each file arrived with proves every episode that
would change**. There is no "best fit": a nearly right order still gives wrong titles. Rehearsed on the
real library of 22 December 2026 (650 shows): 6 certain, 18 for a person, none of the 6 wrong by eye.

- **Numbers and lengths are not proof.** Any list of the right length fits an anime season whose files
  have no titles. Those go to the owner.
- **Orders that agree about every file are one answer** (TMDB often has the same list twice). The one
  split into seasons is chosen, because it keeps up with a show that is still running.
- **A show can have its own language in Plex** (Edit > Advanced, `languageOverride`). The files are judged by
  the English titles, but what Plex shows afterwards is checked in the show's language. Dandadan is set to
  Japanese and was put back on 2026-12-22 because the check waited for English titles.
- **Only orders in the show's own Plex menu count.** A show with an order already set is left alone.
- **A watched mark or resume point on an episode that would change** leaves it for a person.

What a switch does, in order: save the old setting and every poster of the show (`data/orders/<when>-<show>/`),
set `showOrdering`, read it back, refresh the show, wait until Plex shows every title the order promises
(10 minutes at most), and put back any poster Plex replaced. Plex matches the episodes again after a
switch, and a season that had no match before loses its poster even when it is locked (Inside Job season 2,
2026-12-22). If the titles don't come, the old setting and the posters go back and the show is never tried
again. A record still `started` at the next run is a crash, and is put back first.

On by default, at the owner's request (22 December 2026): the rehearsal stood in for a report-only period.
`PLEX_EPISODE_ORDER_ENABLED=0` turns it off, `PLEX_EPISODE_ORDER_MAX_SHOWS` (5) caps a run.

`survey` and `plex-rename` compare a show with the order it has in Plex, not with the usual one. `survey`
never renumbers a show that has its own order or that may need one: Freaks and Geeks would end up in
broadcast order.

By hand: `npx tsx scripts/plex-episode-order.ts` lists the suggestions, `switch "<show>"` says yes to one,
`undo "<show>"` takes one back. Both are a dry run until `--apply`.

## What counts as certain about a number (`solve.ts`)

A whole season or nothing. Every file must have a title in the name it ARRIVED with that matches
exactly one TMDB entry (or run of entries), a running time that agrees, and a number no other file
wants. Then `plex-rename`'s own check must pass on the corrected season. The rules that came from real
near misses, each with a test:

- **A file only takes two numbers when its name backs up both.** Cow and Chicken files hold two
  cartoons and name one. The length fits a neighbour perfectly, and that is still a guess.
- **Name and length must agree.** A CatDog file named for three cartoons is as long as two.
- **A double is only cut to one number when its length really is one episode's.** Otherwise the second
  half disappears from Plex.
- **A number may end up empty.** In a season still being released everything moves down and the last
  number is not out yet. That is not a lost episode.

Left for a person whatever the evidence: specials, shows in another Plex ordering, two versions of an
episode, files in more than one folder, a file that would change folder, **an episode with a watched mark
or a resume point** (marks belong to the episode, so they would end up on the wrong one; only the token's
own account is visible), and **files that were corrected before**.

## Safety rules for renaming (don't weaken these)

1. **Off by default.** `PLEX_EPISODE_CORRECT_ENABLED=1` turns it on, and
   `PLEX_EPISODE_CORRECT_MAX_SEASONS` (3) caps a run.
2. **Renames only, inside one folder.** No copying, no overwriting, no deleting. `orderMoves` works out
   an order in which every name is free when it is needed. A swap goes through `*.episode-check-temp`.
3. **On record before the first rename:** the undo record (`data/corrections/*.json`) and every
   original name (`plex-rename`'s `original-names.ndjson`). Both sit outside `data/out`.
4. **All or nothing.** A failed rename reverses the ones before it. A record still `started` at the next
   run is a crash: `stepsMade` reads from the files how far it got and the season is put back first.
5. **Look again before touching.** Every file of the season, moving or not, must be on disk at Plex's
   size and show no sign of still downloading (`plex-rename/downloading.ts`), the share mounted, and
   Plex healthy. Any other unfinished file in the season folder holds the season too.
6. **Never the same file twice.** If a corrected or undone season looks wrong again, a person decides.

After renaming it waits up to 20 minutes for Plex to show every file under its new number and records
whether it did. It does not undo when Plex is slow: the next survey looks again.

## Telling the owner

One message per run (`ctx.announce`), only with news: which shows got another order or may need one, what was corrected, what would be (switched off), and what newly needs
a person. `plex-episode-check-told` records what was announced, so "Clear output data" makes it announce
everything again and does nothing worse. `data/out/report.md` always has the full list.

## Undo

`npx tsx scripts/plex-episode-check-undo.ts` lists the corrections, with a record name it shows the
reversal, with `--apply` it makes it.

## Testing

`orders.test.ts` and `stages/order.test.ts` (the order rules, and a fake Plex that drops posters as the real one
did), `solve.test.ts` (the rules above on real season shapes), `moves.test.ts` (ordering, swaps, rollback, how
far a crash got, undo) and `stages/check.test.ts` (both stages on a fake Plex that takes its numbers from
the file names, as the real one does). Nothing touches a real Plex or disk.
