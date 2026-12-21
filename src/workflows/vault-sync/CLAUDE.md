# CLAUDE.md — src/workflows/vault-sync/

A mirror that copies the markdown output of five source workflows (eight source
jobs) into the owner's second-brain vault folder on disk. The vault is the owner's browsable
"second brain"; this workflow is the only thing that writes into it.

## How the stage hands data on (ports)

A ports workflow with three stages (see "Ports" in the root `CLAUDE.md`):

| Stage | Inputs | Outputs |
|---|---|---|
| `vault-sync-export` | none | `result` (`vault-export-result`, inline: `{ synced, unchanged, failed }`) |
| `vault-sync-index` | `exported` (the same) | `indexes` (`vault-index-result`, inline: rows, files and action per folder) |
| `vault-sync-check-sources` | `indexes` (the same) | `sources` (`vault-source-check`, inline: `{ checked, behind }`) |

The vault is outside the repo, so the output is what the run did to it rather than the folder
itself. The artifact type is defined in `stages/export.job.ts` (the index stage's is in
`index-contracts.ts`). A
run that failed any item throws before writing `result`, so the stage fails. The files a run
copied are its ledger items (one row per source item under `vault-sync-export`, holding where
it went in the vault). That ledger is real state: it is how the next run knows what is already
in the vault.

What it reads is other workflows' ledgers, not a stage input. The eight job names are
`SOURCE_JOBS` in `lib.ts`, and the stage declares them in `reads`, so the registry refuses to
load if one of those jobs is renamed or removed. Without that, its rows would quietly stop
being mirrored.

## What it does

`vault-sync-export` (the first stage, and the product stage) enumerates the `success` `work_items` rows of the eight
source jobs via `listSuccessWorkItems` and copies each row's `detail.markdown` file into the
vault:

| Source job | Workflow | Vault folder | Filename rule |
|---|---|---|---|
| `enrich-with-llm` | places | `Places/` | `<detail.name>.md` |
| `perfumes-build` | perfumes | `Perfumes/` | `<detail.name> (<CONC>).md` — concentration from the key's 3rd `__` segment |
| `plex-profiles-build` | plex-profiles | `Plex/Movies/` or `Plex/TV/` (key prefix `movie:`/`show:`) | `<detail.name> (<year>).md` — year read from the source file's frontmatter |
| `workouts-progress` | workouts-sync | `Workouts/` | `July 2026.md` from the `YYYY-MM` key |
| `media-reviews-books` | media-reviews | `Reviews/Books/` | `<detail.name>.md` — the jobs already compute `Title (Author)` |
| `media-reviews-movies` | media-reviews | `Reviews/Movies/` | `<detail.name>.md` — `Title (year)`, or bare `Title` when the site has no TMDB date |
| `media-reviews-tv` | media-reviews | `Reviews/TV/` | `<detail.name>.md` — `Title (year)`, same rule as movies |
| `media-reviews-albums` | media-reviews | `Reviews/Albums/` | `<detail.name>.md` — `Title (Artist)` |

Names are sanitized (`sanitizeFilename` in `lib.ts` — strips `\/:*?"<>|` + control chars,
caps length, falls back to the item key). A collision between two different items gets a
stable ` (<sanitized source key>)` suffix on the later one — compared CASE-INSENSITIVELY,
because the vault sits on a default-macOS (case-insensitive) filesystem where two names
differing only in case are the same file (found live: two reviews of the same film differing
only in the case of "of" silently overwrote each other before this).

## The status file (`<vault>/.sync-status.json`)

Copying only what sources finished means a source that fails every night (places on
exhausted Gemini credits, Nov to Dec 2026) still leaves vault-sync green. So every run, failed
ones included, ends by writing a report into the vault (`status.ts`, called from
`runVaultExport` after the copy, atomically via temp file + rename):

- `status`: `failed` if the copy threw or any item failed, `partial` if the copy was clean but
  a source workflow's latest finished run was not `success`/`skipped`, else `success`.
- `copy`: `{ status, synced, unchanged, failed, error? }`.
- `sources`: one entry per source workflow (`SOURCE_WORKFLOWS` in `status.ts`, with the vault
  folders it fills): the latest finished run's `status` (`success`, `partial`, `failed`,
  `cancelled` or `never`), `last_run_at`, `last_success_at`, `end_reason`. A run still in
  progress is skipped.

Times are ISO UTC, `schema: 1`. The reader is `chat/src/sync-status.ts` in the SecondBrain repo
(the chat app's freshness line); change both together. A report that can't be written is
logged as a warning and never fails the run. The SecondBrain repo gitignores the file.

## The source check

`vault-sync-check-sources` runs last. It fails, naming them, if any source workflow's latest run
was `partial` or `failed`, so this run ends `partial` on the dashboard instead of looking green.
The copy and the indexes are finished by then. It sends no push for that (`quietFailure: true`),
because the source workflow has sent its own. A failure of the copy or the indexes is still pushed.

- **Each failure is reported once.** Only a source run that finished after the last vault-sync run
  that got this far counts. Otherwise a monthly source that broke would flag every daily sync for a
  month. A source that breaks every night is reported every day. `.sync-status.json` has no such
  limit: it keeps saying `partial` until the source recovers.
- A source that has never run, or whose run was cancelled, is not an error here.

## Vault location + test guard

`SECOND_BRAIN_VAULT_DIR` env var, defaulting to `~/SecondBrain` via `homedir()` — never a
hardcoded `/Users/...` literal (repo self-containment rule). The path is routed through
`resolveWorkflowDataDir` in `config.ts`, so under `npm test` it redirects to a per-process
temp dir and the suite can never touch the real vault (the same guard every workflow's
dataDir gets). The stage also takes an injectable `vaultDir` opt for tests.

## Mirror semantics (protect these)

- **Copy-only, overwrite-on-change, never delete.** Source files stay in each workflow's
  `data/out`; the vault is a READ-ONLY mirror the owner does not edit, so overwriting is
  always safe. Nothing is ever deleted from the vault — a renamed item leaves its old copy
  behind with a warn log (orphans are log-only), and a source item that later disappears
  just stops being refreshed.
- **Idempotency — the `sourceUpdatedAt` marker.** The exporter's own `work_items` ledger
  keys each item `<sourceJob>::<sourceItemKey>` and stores the source row's `updated_at`
  at copy time. An item is re-copied only when: it has no exporter row yet, the source
  row's `updated_at` has moved (plex-profiles re-marks its row whenever Plex's own
  `updatedAt` moves; workouts re-marks on an in-month re-run), or the vault copy
  was deleted by hand. A steady-state run is a pure DB compare — no file reads, no writes.
- **Workouts per-month files (since 2026-08).** `workouts-progress` writes one file per
  month (`workouts-sync/data/out/workouts-progress-<YYYY-MM>.md`), so every ledger row
  points at its own surviving file and workouts needs no special-casing here. History:
  it used to write ONE static slot file overwritten monthly, which forced the exporter
  to sync only the latest month and close out older never-synced rows with a deliberate
  `success` row (`note: content unrecoverable`, no `vaultPath`). Those legacy closed-out
  rows still exist in the ledger and must stay untouched — their markers never move, so
  they classify as unchanged forever.
- **T447 — never a vault path in `detail.markdown`/`detail.path`.** The exporter's success
  detail keeps `detail.markdown` pointing at the SOURCE repo file (which the store
  relativizes as usual, and which the dashboard Output section's View button can preview);
  the vault destination lives in `detail.vaultPath` (vault-relative), a key
  `normalizeDetailPaths` ignores.

## The folder indexes

`vault-sync-index` runs after a successful export and writes an `_index.tsv` into each data
folder of the vault: Places, Perfumes, Plex/Movies, Plex/TV and the four Reviews folders. An
index has a header, then one row per file sorted by path, holding the facts questions filter
on most. Some of those only exist in the body of a profile (runtime, resolution, scores,
opening hours). The vault's chat sessions search the index first and read only the files they
settle on.

- **Columns** are declared in `INDEX_SPECS` (`index-lib.ts`) and documented for readers in
  each vault folder's own `CLAUDE.md`. The order is part of that contract, because the search
  patterns there match columns left to right. Add new columns at the end, and update the
  vault doc in step.
- **Plex rows are joined to the owner's reviews** on `tmdb_id`: `my_rating` and `review_date`
  are blank when there is no review. A rating of 0 is a real rating and shows as `0`. A title
  reviewed twice takes the later review.
- **`duplicate`** (Plex only, last column) marks every profile except the most recently updated
  one for a `tmdb_id`. Plex gives a re-added title a new key, which makes a second profile, and
  the vault never deletes the first, so about one profile in five is a repeat.
- **It reads the vault, not the ledgers.** Every index is rebuilt from the files that are
  there, so copies left behind by a rename are listed too. An index whose content has not
  changed is not rewritten, and a changed one is replaced in one step.
- **A failed export skips it,** and the previous indexes stay until the next good run.
- **Never the diary.** `Diary/` is not in `INDEX_SPECS`, and a test keeps it out. `Listening/` and
  `Workouts/` are left out because they hold a handful of files each.
- A file with no frontmatter still gets a row with its path, and the run logs a warning.

To build them by hand against the vault as it is now, without copying anything:

```sh
npx tsx src/workflows/vault-sync/index-cli.ts            # dry run, prints the plan
npx tsx src/workflows/vault-sync/index-cli.ts --apply    # write them
```

`--only Places,Plex/TV` limits it, and `--resume` carries on after a run that failed. Applied
runs log each folder's start, finish or failure to `data/index-journal.jsonl` and
`data/index.log` in this folder.

## The vault's `Listening/` folder

Its notes came from the `listening-digest` workflow, removed in December 2026 when Last.fm put its
API behind a paid plan. The notes stay in the vault (nothing is ever deleted there) but no longer
get new ones.

## Limits / schedule

Daily 07:30 (`30 7 * * *`), after the nightly perfumes (02:00) / places (03:00) /
media-reviews (04:00) runs. The clock is only the usual case. The manifest also lists the
five source workflows in `after` (`places`, `perfumes`, `plex-profiles`, `workouts-sync`,
`media-reviews`), so if one of them is still running when this starts (a
long places night, the Saturday plex-profiles rebuild), the run waits for it to finish
before copying anything. The wait shows in the run's log and can be cancelled, and after
`LOCALJOBS_AFTER_MAX_WAIT_MS` the run starts anyway. `after` is not a trigger and does not
care whether the other run succeeded. The export has a 10 minute timeout and 2 retries, the index 5 minutes and 2 retries. No
`inputKeys()` → not limitable: enumeration is a DB read of other jobs' ledgers, not a live
external source, so there is no `inputKeysService` to name (T583) and a run-limit has
nothing meaningful to bound. No paid calls, no services — pure local file copies.

## Out of scope (v1, deliberate)

Deleting vault files for removed source items; syncing non-markdown artifacts
(`progress-data.json`, `workouts-history.json`); synthesizing frontmatter for the
workouts reports (copies are byte-identical); Obsidian-specific features. Adding
a new source workflow = extend `SOURCE_JOBS` + a case in `vaultTargetFor` (`lib.ts`), and an
entry in `INDEX_SPECS` (`index-lib.ts`) if the folder is big enough to need an index.
