# CLAUDE.md — src/workflows/plex-episode-check/

Once a week: is every TV file the episode Plex says it is? Where the answer is no and the right
numbers are certain, it corrects them by renaming the files inside their season folder.

**Why it exists.** Plex takes an episode from the number in the file name. TMDB and the release often
count a season differently (a double episode counted once or twice, another running order), and then
Plex shows the wrong episode. `plex-rename` spots that (`identity.ts`) and leaves the file alone, but
only for files waiting to be renamed, and it never works out the right number. This workflow does both.

## Stages

| Stage | Depends on | Inputs | Outputs |
|---|---|---|---|
| `plex-episode-check-survey` | nothing | none | `seasons` (`plex-episode-check-survey`) |
| `plex-episode-check-correct` | survey | `seasons` | `corrected` (`plex-episode-check-correct`) |

Both artifacts are ledgers. `survey` is read-only and re-records one row per doubtful season every run
(pruned when the read was complete). Verdicts: `correct` (with the exact renames), `person` (with the
reasons), `refresh` (the numbers are right, Plex shows an old title). `correct` is the only stage that
touches files. Sunday 05:45 (inside the quiet hours), `after` plex-rename and the poster backup and lock.

## What counts as certain (`solve.ts`)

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

## Safety rules (don't weaken these)

1. **Off by default.** `PLEX_EPISODE_CORRECT_ENABLED=1` turns it on, and
   `PLEX_EPISODE_CORRECT_MAX_SEASONS` (3) caps a run.
2. **Renames only, inside one folder.** No copying, no overwriting, no deleting. `orderMoves` works out
   an order in which every name is free when it is needed. A swap goes through `*.episode-check-temp`.
3. **On record before the first rename:** the undo record (`data/corrections/*.json`) and every
   original name (`plex-rename`'s `original-names.ndjson`). Both sit outside `data/out`.
4. **All or nothing.** A failed rename reverses the ones before it. A record still `started` at the next
   run is a crash: `stepsMade` reads from the files how far it got and the season is put back first.
5. **Look again before touching.** Every file of the season, moving or not, must be on disk at Plex's
   size and older than `PLEX_RENAME_MIN_AGE_DAYS`, the share mounted, and Plex healthy.
6. **Never the same file twice.** If a corrected or undone season looks wrong again, a person decides.

After renaming it waits up to 20 minutes for Plex to show every file under its new number and records
whether it did. It does not undo when Plex is slow: the next survey looks again.

## Telling the owner

One message per run (`ctx.announce`), only with news: what was corrected, what would be (switched off), and what newly needs
a person. `plex-episode-check-told` records what was announced, so "Clear output data" makes it announce
everything again and does nothing worse. `data/out/report.md` always has the full list.

## Undo

`npx tsx scripts/plex-episode-check-undo.ts` lists the corrections, with a record name it shows the
reversal, with `--apply` it makes it.

## Testing

`solve.test.ts` (the rules above on real season shapes), `moves.test.ts` (ordering, swaps, rollback, how
far a crash got, undo) and `stages/check.test.ts` (both stages on a fake Plex that takes its numbers from
the file names, as the real one does). Nothing touches a real Plex or disk.
