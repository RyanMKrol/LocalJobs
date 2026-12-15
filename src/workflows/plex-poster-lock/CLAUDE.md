# CLAUDE.md: src/workflows/plex-poster-lock/

Once a week (Sundays 04:30, `30 4 * * 0`) it locks the poster of every film, show and season in
Plex that is not locked yet. Normally that is the handful of titles added since the last run.

Plex's nightly metadata refresh can replace an unlocked poster and leaves a locked one alone. In
the three days to 2026-12-15 it replaced 2 of 29 unlocked posters it refreshed and none of 382
locked ones. A lock belongs to the title, not the picture, so it stays on when the owner chooses or
uploads another poster.

**What a lock does not do:** stop a re-match. When Plex ties a title to another catalogue entry it
replaces the poster and leaves the lock showing as on. Catching that is the job of
`plex-poster-backup` (`../plex-posters/`), which alerts on any changed poster.

## Stage

| Stage | Depends on | Inputs | Outputs |
|---|---|---|---|
| `plex-poster-lock-run` | nothing | none | `result` (`plex-poster-lock-result`, inline) |

It lists every title with the poster backup's own `runList`, so the two always agree on what is in
the library, then locks, then reads the locks back.

## Invariants worth protecting

- **It sets the lock and nothing else.** It never selects, uploads or removes a poster.
- **It is a separate workflow so that the backup stays read-only towards Plex.** Do not fold it in
  as a fifth stage. `after: ['plex-poster-backup']` makes it wait for a backup still running, so a
  new title's poster is archived before it is locked.
- **More than `PLEX_POSTER_LOCK_MAX` (200) unlocked at once locks nothing and fails.** That many
  means Plex lost its locks (a rebuilt or restored database), and the posters showing may be its
  defaults. Locking those would make the damage stick.
- **An unknown lock stops the run.** `null` from `runList` means Plex did not say. It is never
  treated as unlocked.
- **The read-back decides, not the response.** Plex can answer 200 and change nothing (the poster
  selection endpoint does exactly that when given the wrong key).
- **`lockPoster` (`src/core/plex-posters.ts`) refuses a request without a kind, one numeric id and a
  library.** The same endpoint without an id locks a whole library.
- **No ledger.** Plex holds the locks, so each run starts from what is true now.

Libraries named in `PLEX_POSTER_IGNORE_LIBRARIES` (default `Downloadable Library`) are left out, and
so is a title with no poster.

To unlock one poster again, use the padlock beside "Poster" in Plex's Edit dialog; the next run will
lock it again.

## Files

- `plex-poster-lock.workflow.ts`: the manifest. `config.ts`: the one setting. `contracts.ts`: the result.
- `stages/lock.job.ts` and `stages/lock.ts`, with `stages/lock.test.ts` against a fake Plex.
- `src/core/plex-posters.ts` (and its test): reading and setting locks, shared with
  `plex-poster-backup` and `plex-rename`.
