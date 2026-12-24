# CLAUDE.md — src/workflows/plex-rename/

Years of accumulated release-named files (`[Erai-raws] Mob Psycho 100 II - 05 [1080p].mkv`,
`10.Cloverfield.Lane.2016.2160p...`) were matched in Plex only via manual fix-ups. If the Plex
database were ever lost, none of that matching is reproducible from the filenames. This workflow
renames files/folders to the canonical Plex conventions — `Title (Year) {tmdb-N}/Title (Year)
{tmdb-N}.ext` for movies, `Show (Year) {tvdb-N}/Season NN/Show (Year) - sNNeNN - Title.ext` for TV,
plus a `.plexmatch` per show folder — using **Plex's own current matches as the source of truth**, so
the library becomes deterministically re-discoverable from disk alone.

As of December 2026 the workflow is switched off in the dashboard. The owner confirmed that is
intended, so do not turn it back on, and do not report it as a fault.

## Safety doctrine (the owner's hard requirements — never weaken these)

1. **Never delete content that isn't verifiably replicated — and never rewrite bytes without
   verification.** Two move strategies (2026-08), chosen per move by whether bytes actually travel:
   - **Same-share (and not case-only) → ONE atomic rename** (`performAtomicRenameMove`): metadata
     only, the file's bytes are never read or rewritten, so there is nothing that CAN corrupt and
     nothing to checksum — and it's instant, which is what makes the ~26k same-share bulk of the
     library finishable in days instead of months of I/O. Crash-safe inherently (rename is atomic;
     the file is always fully at exactly one path). Space/utilization checks are skipped — a
     rename consumes no space.
   - **Cross-share (or case-only) → copy → checksum-verify → delete-original**
     (`performVerifiedMove`): stream-copy to `<target>.plexrename-partial` (never a media
     extension, so Plex can't scan a half-copy), SHA-256 both sides, atomically finalize
     partial → target, and ONLY then delete the source. The journal's copy-verified record is
     written before any delete is eligible. Worst crash outcome = a dead extra file, never a
     lost one.
   The journal records each move op's `strategy`, and the undo script reverses each the way it
   was applied (rename back / verified copy back).
2. **Write-AHEAD journal.** Intent is appended + fsync'd to the per-run NDJSON journal BEFORE each
   filesystem operation runs; completion records after. Ledger success is only recorded after the
   journal's item-done is flushed. (This is deliberately stronger than plex-language-fix's
   write-behind applied-log.)
3. **Hard per-op state gates.** Before every operation, apply re-asserts the disk is exactly as
   expected (source present at Plex's recorded size, target absent, mount healthy); after, it
   re-stats and re-hashes. Any surprise aborts the item — never "probably fine".
   The **volume-overburden guard** is part of this: a move soft-skips when the TARGET volume's
   projected utilization after the copy would exceed `PLEX_RENAME_MAX_VOLUME_UTILIZATION`
   (default 92%) — so moves onto a filling volume halt instead of filling it (load-bearing:
   volume1 was measured at 88% when this was added; cross-share consolidation adds data to a
   target volume permanently). The absolute free-space margin check still applies too.
4. **Folder removal is structurally incapable of deleting files**: only `rmdir` on a directory a
   fresh `readdir` shows empty, never a library root or ancestor. A half-moved folder (daily quota
   hit mid-folder) keeps its remaining files by construction.
5. **Mount-missing ≠ file-missing.** A mapped share root that's absent OR an empty directory (the
   stale-mountpoint trap) marks items `mount-missing` (routine, zero mutations); `file-missing`
   (mount healthy, file gone) is the alarming one.
6. **Never overwrite, never guess.** Target exists → skip. Metadata ambiguous/unmatched → typed
   skip. Existing `.plexmatch` (source tree, or divergent content at the target) → skip. Non-media
   siblings whose ownership is unclear (a lone `English.srt`) are left behind and reported.
7. **Know which episode a file is before numbering it, and never lose its original name**
   (2026-12). An episode rename is held when the evidence disagrees with Plex or cannot be
   fetched. The original name is saved to `original-names.ndjson` before the move. If that write
   fails, the file is not moved.

## DAG: 5 stages, all keyed `${ratingKey}::part${partId}`

```
plex-rename-discover → plex-rename-plan → plex-rename-verify → plex-rename-apply → plex-rename-confirm
   (read-only, root)     (read-only)         (read-only, fs)      (MOVES FILES)       (no file changes)
        └── also feeds verify, apply and confirm directly
```

## How the stages hand data to each other (ports)

A ports workflow (see "Ports" in the root `CLAUDE.md`). The data travels in the `work_items`
ledger, so every artifact in `contracts.ts` is a `ledgerArtifact`: a stage's rows ARE its output.
There are no hand-off files.

| Stage | Depends on | Inputs | Outputs |
|---|---|---|---|
| `plex-rename-discover` | nothing (root: `inputKeys()`) | none | `files` (`plex-rename-discover`) |
| `plex-rename-plan` | discover | `files` | `plan` (`plex-rename-plan`) |
| `plex-rename-verify` | discover, plan | `plan`, `files` | `verdicts` (`plex-rename-verify`) |
| `plex-rename-apply` | discover, verify | `verdicts`, `files` | `applied` (`plex-rename-apply`) |
| `plex-rename-confirm` | discover, apply | `applied`, `files` | `confirmed` (`plex-rename-confirm`) |

Each artifact key is also the job name whose ledger holds the rows. verify, apply and confirm
each read the discover rows as well as the stage before them, and every read needs an edge, so
each depends on discover directly. The product stage is apply (`product: true`): the dashboard's
Output section shows the files that have been moved, not what confirm (the last stage) records.

The engine commits each ledger output when its stage ends, which runs the artifact's check, and
confirms it again before a consuming stage starts (see "The checks" below). The stages do not
call `ctx.input()`: they read the upstream rows themselves through `stages/ledger.ts`
(`ledgerSuccessRows`). Declaring the inputs is what puts the checks in front of each stage.

What each stage records, all under its own job name and the shared key:

| Ledger (job name) | Rows | Lifetime |
|---|---|---|
| `plex-rename-discover` | one `success` row per physical file, with the Plex-side snapshot | re-recorded every run, pruned |
| `plex-rename-plan` | one `success` row per discovered file: `decision` is `rename` (with `from`, `to`, `ops`), `already-canonical` or `skip` (with `reason`) | re-recorded every run, pruned |
| `plex-rename-verify` | one `success` row per `rename` plan row: `eligible` true (local paths, bytes, sidecars, `.plexmatch` write) or false (with `reason`) | re-recorded every run, pruned |
| `plex-rename-apply` | `success` once a file is moved (`from`, `to`, `sha256`, `bytes`, `appliedAt`, the run's report as `markdown`, the captured `artwork`); `skipped` for a soft skip at apply; `failed` for an aborted item | a `success` row is permanent |
| `plex-rename-confirm` | `success` when Plex shows the file at its new path (or `reason: 'reassociated'`); `skipped` while a rescan is pending; `failed` past the grace window | a `success` row is permanent |

Schedule: daily at 05:00 (`0 5 * * *`). Timeouts: discover 1 hour, plan 15 minutes, verify
30 minutes, apply 96 hours, confirm 6 hours. Every stage has 3 retries except apply, which
has 1.

## The stages

- **discover**: LIVE library walk (deliberately NEVER cached, unlike plex-language-fix's 3h-cached
  reads: a rename pipeline must not plan off a stale listing, so `lib.ts`'s fetch helpers pass no
  cacheKey). Records one SNAPSHOT row per physical file, re-marked every run: path, `Part.size`,
  tmdb/tvdb/imdb ids off the item's own Guids, movie year/edition, episode numbering/titles/
  air-dates. A multi-episode file is grouped by FILE PATH into one row (keyed by the FIRST leaf's
  ratingKey and part id) listing every episode. Plex does not reliably share one part id across
  the leaves of one file, so the path is what identifies "the same physical file". Library roots
  come from Plex's own section `Location` paths, with no env var. `inputKeys()` is the same live
  walk (T485), `inputKeysService: 'plex'`.
  **Which files a limited run picks.** Only files apply could act on. Plan declares
  `settles` for "already canonical" and "skip", and verify for "not eligible", because no
  later stage ever records those files; without it they looked unfinished for ever and a
  limited run always picked one and did nothing. Verify's verdict is recomputed every run,
  so a file that was too recent becomes selectable once it is eligible.
  **Snapshot ledgers self-prune (2026-08-11):** discover/plan/verify each end an UNLIMITED run by
  deleting their own rows whose keys this run didn't re-mark (`pruneSnapshotRows` in store) —
  keys that stop being emitted are GHOSTS (found live: pre-grouping-fix double-episode rows
  lingered and re-noised every apply run as "source no longer present" soft-skips). Limited runs
  never prune (they only re-mark selected roots), and the once-ever apply/confirm ledgers are
  NEVER pruned — deleting those rows would re-arm already-done mutations.
- **plan**: logs each rename and each skip, but only the COUNT of already-canonical files (a line
  each was 28,000 lines a run). Naming-engine computation (`naming.ts`), recomputed every run (plans are derived
  state), then the episode identity check (`identity.ts`, next section), which can only turn a
  rename into a skip. No media files, no Plex. Passes `siblings: []` — sidecar enumeration is verify's job, because
  directory listings are a FILESYSTEM fact. Cross-item collision pass (`finalizePlan`) downgrades
  duplicate targets deterministically. Detail carries from → to per item (the StageIoPanel report
  the owner reviews during probation).
- **verify**: the only fs-touching read stage (via `callService('fs', ...)` through the injectable
  `ReadFsSeam`). Mount preflight per `PLEX_RENAME_PATH_MAP` pair; maps Plex-side → local paths;
  asserts BOTH sides' shares are mounted + healthy (cross-share consolidation moves are
  legitimate — see the home-root rule below), source exists at exactly Plex's recorded size, no sign
  of a download still running (see "Files that are still downloading"), target absent (case-only excepted),
  sidecars enumerated from the REAL listing (`planSidecars`, movie folders also carry fixed-name
  assets; episodes never move release-folder assets into Season dirs), sidecar-target collisions,
  and the `.plexmatch` rules (source-tree hit → ineligible; identical target content → write op
  dropped; divergent → ineligible). Recomputed every run.
- **apply**: the ONLY stage that changes files (`stages/apply.ts`). Both modes start the same
  way: select the eligible, not-yet-applied items; run the hard mount preflight (any needed share
  unhealthy means ZERO mutations, nothing marked, run success); then size the batch from the
  daily quota on the `job_usage` meter (`PLEX_RENAME_MAX_PER_DAY`, default 30 media files;
  sidecars uncounted; `recordUsage` per applied file) and the optional per-run cap
  (`PLEX_RENAME_MAX_PER_RUN`, default 0 = none). REHEARSAL MODE (until
  `PLEX_RENAME_APPLY_ENABLED=1`) then logs the batch, writes a REPORT-ONLY markdown and stops: no
  journal, no ledger marks, no Butler, zero mutations (a journal file existing always means real
  intent). When enabled it goes on, in this order: the Plex health probe (see "Plex health
  gate"); crash reconciliation of any unresolved journal BEFORE new work (target-only: roll
  forward; both sides identical: delete the source after hash equality; divergent or neither:
  fail loud, never guess); at most one Plex Butler DB backup per day before the day's first
  mutation (WARN-only: it protects the DB, not files). Then per item: re-check EVERYTHING at the
  moment of truth (existence, exact size, no sign of a running download, target absent, free space and volume
  utilization for a copy, sidecar targets still clear). Any drift is a SOFT skip, recorded as a
  `skipped` row and recomputed next run. Then journal the full op list and execute mkdir →
  write-plexmatch → media move → sidecar moves → rmdir-if-empty, with write-ahead journaling per
  step. A same-share move goes through `performAtomicRenameMove`, a cross-share or case-only
  move through `performVerifiedMove` (see the safety doctrine). Ledger success only after the
  journal's item-done is flushed; once-ever per file. Postamble: per-run report markdown
  (`data/out/reports/`), targeted `plexRefreshSection` per changed dir (falling back to
  full-section past 30 dirs, WARN-only), `run-end`, and a thrown error if any item failed.
- **confirm**: post-verification (`stages/confirm.ts`) that Plex re-associated each moved file. It
  never touches a file; its only writes are re-selecting artwork in Plex and locking a poster it
  put back (see "Artwork continuity"). One live fetch per applied-not-yet-confirmed item: the new path at the same
  ratingKey is a success (once-ever, watch state intact). The old path still showing is `skipped`
  (retryable) until `PLEX_RENAME_CONFIRM_GRACE_DAYS` (14) past `appliedAt`, then a loud failure.
  A ratingKey that no longer resolves, or now reports some other file, is checked against THIS
  run's discover snapshot: a Plex item at exactly the target path whose ids match the ones the
  canonical name embeds confirms the file as `reassociated` (the consolidation-merge case, see
  "Three gaps" below). With nothing at the target path it stays `skipped` inside the grace window
  and fails loud after it (plex-library-guard independently alerts on a vanished key). Transient
  fetch errors are soft skips.

## An incomplete walk never prunes, and fails the run (2026-11)

`discover` swallowed a per-title Plex fetch error with a warn line, then ended an
unlimited run by pruning every snapshot row whose key it had not re-marked. So one
failed request for one show deleted that show's rows from the discover snapshot, and
plan and verify (which read it) then pruned theirs too: the show silently fell out of
the pipeline for that run. `runDiscover` now counts walk errors. If there are any it
records everything it did read, prunes NOTHING, and throws naming the titles, so the
run is retried and reported instead of planning from a partial picture of the library.

## Files that are still downloading (`downloading.ts`, 2026-12)

Downloads land straight in the library folders, some take days, and Plex lists them while they come
in. **The size proves nothing:** the download app makes a file at its full size on the first day and
fills it in, so it equals Plex's size all along. A file is left alone when any of these holds:

1. It has a name download apps give unfinished files (`.!qB`, `.crdownload`, ...). The owner's
   app did not add one in December 2026.
2. It, or a subtitle or artwork file that would move with it, changed within
   `PLEX_RENAME_MIN_AGE_DAYS` (7). A setting that is not a number means 7, never "off".
3. Either is true of another file in the same release folder (the top folder below the library). A
   season is one download, and taking a finished episode out makes the app fetch it again.
   Folders with a `{tmdb-N}` style tag are the library's own, so this does not apply to them.
4. It has holes. What has not come in yet reads back as zeros, which finished video never holds. 64 places
   of 64 KB are read. This is the only sign of a download that stalled more than a week ago.

`verify` checks 1 to 3, `apply` checks all four again just before the rename. `plex-episode-check` and
`scripts/plex-rename-cleanup-leftovers.ts` use the same module (the script only 1 to 3). Tried on the
real library on 2026-12-24: 12 of 219 files had holes, all changed in the three days before. Known
limit: a download that stalled over a week ago with about 1% missing is found only half the time.

`.<hash>.parts` files are not a sign. qBittorrent keeps one for every download with a file left out,
finished or not: there were 59, some more than two years old.

## The naming engine (`naming.ts`) — pure, exhaustively table-tested

- **ID policy:** movies prefer `{tmdb-N}` (repo identity convention) falling back to `{imdb-ttN}`;
  shows prefer `{tvdb-N}` falling back to `{tmdb-N}`; **no id → skip `missing-id`** — an unmatched
  title's Plex metadata is filename-derived garbage, and renaming from garbage cements a wrong
  match. Movies also require a year (`missing-year`); shows don't (the folder id carries matching).
- **Sanitizer hazards encoded** (each is a real, documented Plex scanner behaviour): semicolons
  deleted (`Steins;Gate` truncates at `;`), colon → `" - "` with the leading space (`"- "` changes
  the parse), `[ ]` → `( )` (bracket content is Plex's ignore marker), `{ }` deleted (reserved for
  hint tags), NFC normalization (SMB/macOS NFD hazard), 255-byte component budgets (episode titles
  are all-or-nothing: dropped entirely rather than mid-truncated), and the exclusion-filter guard
  (never generate the word "sample" on a <300MB file, never a folder named like Plex's special
  dirs: `Extras`, `Behind The Scenes`, `Plex Versions`, …).
- **Conservative v1 skips:** multi-version items (>1 Media), non-contiguous multi-episode files,
  disc images (VIDEO_TS/BDMV/.iso), anything inside `Plex Versions/` or hidden/system dirs.
  Multi-part (>1 Part on one Media) DOES rename with ` - ptN`. Editions get `{edition-...}` on the
  file name only (folder shared).
- **`.plexmatch`:** identity pins only (title/year + every known id), NO `ep:` lines (canonical
  `sNNeNN` names parse deterministically; per-episode hints couple the file to exact paths).
- **Numbering:** names come from Plex's OWN parentIndex/index, which this library takes from TMDB.
  The `{tvdb-N}` in a folder name only identifies the show. The engine cannot tell that Plex has
  the wrong episode. `identity.ts` does that.
- **A year Plex already put in the title is not added again** ("The Newsroom (2012)"). About 800 files
  named before 2026-12 sit in folders with the year twice. Those shows keep it, new episodes
  included, because a second folder for the same show would be worse (`keepDoubledYear`).
- **Multi-episode files** carry every title (`s06e04-e05 - Niagara (1) & Niagara (2)`), falling
  back to the first title, then none, when the name is too long. Files named before 2026-12 carry
  only the first title. That still counts as canonical, so they are not renamed again.
- **One folder per show — the home-root consolidation rule (2026-08).** A show split across
  shares (e.g. seasons 1–2 on volume2, 3–5 on volume1) consolidates into ONE folder on its HOME
  root: `chooseShowHomeRoots` picks, per show, the library root already holding the most BYTES of
  it (each file weighs bytes + 1; ties resolve to the lexicographically first root — fully
  deterministic), and `plan` passes it as `RenameInput.homeRootPath`, overriding the file's own
  root for the TARGET. The minority share's files plan cross-share moves — safe because the move
  procedure is copy → verify → delete (never a rename), which crosses filesystems exactly as
  safely as it moves within one, and all bytes route through the Mac over SMB either way. Movies
  are per-item single folders on their own share by construction.
- **Folder strategy:** uniform "move out into a fresh canonical folder, never rename a directory in
  place" — old release folders keep their junk and are listed as leftovers in the report;
  cleanup of folders still HOLDING files is report-only. **Leftovers are only reported when the
  file actually LEAVES its folder** (`leavesFolder` in verify, 2026-08-19): "left behind" means
  "I vacated this folder and declined to claim these", which is meaningless for an in-place
  rename (case-only, or Plex revising an episode title) where the source folder IS the
  destination. Without that guard `planSidecars`' "every sibling I can't attribute" enumeration
  reports the rest of the season — the 2026-08-19 run listed 110 files, all of them indexed
  library media and their subtitles, under a heading telling the owner to clean them up. Sidecar
  MOVES are untouched by this; only the reporting narrowed. Emptied dirs
  are removed via plain `rmdir-if-empty` — including the emptied ANCESTOR chain (2026-08-11:
  nested release wrappers like "Mr Robot S01-S04 …/Season S02/" left an empty outer husk once
  drained; apply now climbs bottom-up, journal op carries `stopRoot`), each step structurally
  incapable of deleting files and stopping strictly below the library root. Pre-fix husks (4)
  were swept by hand.

## The episode identity check (`identity.ts`, 2026-12)

**What went wrong.** Plex decides which episode a file is from the number in its name. The sweep
renamed files by Plex's current list without asking whether the number still meant the same
episode. TMDB often lists a double episode once where the release counted it twice (The Office
s06e04-05, Niagara). Every later file in that season was then shown as its neighbour, and the
rename wrote the wrong title into the name, destroying the evidence. About 520 files were affected.

**The check.** It runs in plan, for every show with an episode rename waiting, and looks at all of
that show's files. Evidence: the file's original name, its running time, and TMDB's current season.

| Reason | Meaning | Who sorts it out |
|---|---|---|
| `wrong-episode` | the original title belongs to a different episode | plex-episode-check, or by hand |
| `episode-count` | the file covers more or fewer episodes than Plex gives it | plex-episode-check, or by hand |
| `season-on-hold` | another file in the season is wrong, so this one may have moved too | clears with the season |
| `plex-out-of-date` | TMDB has a newer title, or the name already matches TMDB | refresh the show in Plex |
| `unmatched-episode` | Plex has no real match, its title comes from the file name | clears when Plex matches it |
| `catalogue-unavailable` | TMDB could not be reached | next run retries |

This workflow only holds and logs. `plex-episode-check` runs the same check over the whole library
once a week, corrects the seasons it can be certain about, and sends the one notification. Design rules:

- **Doubt means hold, never guess.** The check never proposes a different number.
- **No title in the original name is not doubt.** Most anime releases have only a number. Those are
  checked by running time alone, so a same-length mix-up in such a season is not detectable.
- **A show with an episode order of its own in Plex is compared with that order** (`seasonReader` in
  `catalogue.ts`), so a deliberate choice, or a switch made by `plex-episode-check`, is not reported as
  an error. An order that is not TMDB's can't be read, and neither is a season whose titles don't agree
  with Plex's: those are checked against Plex's own titles only.

**`data/original-names.ndjson`** (`original-names.ts`) is append-only and outside `data/out/`, so
"Clear output data" does not remove it. Chains are followed by path AND size, because renumbering
a season gives one file the name another file had before. Never follow them by path alone.

## Plex health gate (2026-08-11 incident)

Apply probes Plex's **database-backed** health (`probePlexHealth` in `lib.ts` —
`/library/sections` under a hard `PLEX_RENAME_HEALTH_TIMEOUT_MS` budget, default 15s; NEVER
`/identity`, which a saturated server still answers instantly) BEFORE each batch and every 25
items during one. Pre-batch failure → the whole batch defers (zero mutations, run success);
mid-batch failure → stop early, unprocessed items lead the next run. Rationale: file moves
don't need Plex, but every batch triggers rescans + analysis on the same disks Plex's DB lives
on — during the live incident (five same-day batches + five Butler DB backups + Plex analyzing
~2,200 re-scanned files) the NAS saturated, Plex's DB-backed API hung, and clients showed the
server unavailable. The Butler backup is also once-per-day now (its own `job_usage` meter),
not once-per-batch.

## Operating the backlog sweep (2026-08-09 → 2026-08-15) — what the full-library run taught

The whole ~27k-file backlog was swept in batches over a week (30/day → 1,000 → 2,000 → 5,000 →
one 14,419-item run). Final state: **26,902 files moved, zero failed items, zero dangling
partials**, every journal closing with a matching `run-end`. Four operational facts worth
keeping, none of which are visible from the code alone:

- **Restarting the daemon kills an in-flight batch.** A restart hard-kills the apply child and
  the fresh daemon reaps the run as `cancelled`; this happened three times (twice from the
  autonomous loop, once from a parallel session deploying an unrelated workflow mid-batch).
  Always restart via `scripts/safe-restart.sh`, which refuses while a workflow run is active.
  The interruptions cost nothing but time — each stranded partial was reconciled away on the
  next run, exactly as designed.
- **Long batches need timeout overrides on BOTH mutating and verifying stages.** `apply`'s
  original 6h default was far short of a multi-thousand-file batch (cross-share copies run
  ~55 files/hour vs ~1,200/hour for same-share renames); it was overridden to 96h from the
  dashboard. `confirm` is the subtler one: it makes ONE live Plex call per applied item, so a
  ~10k-item confirm backlog blew its 30-minute default three times in a row, each attempt
  making partial progress. Overridden to 6h. Both overrides were folded into the manifests as
  the real defaults in December 2026.
- **The health valve genuinely fires on big batches.** The 14,419-item run stopped itself at
  item 13,276 when Plex stopped answering inside the 15s window; the remaining 1,144 items led
  the next run and applied cleanly. Working as intended — treat an early stop as routine, not
  as a failure.
- **Watch state survives renaming; a changed ratingKey does not mean lost history.** Verified
  live: shows watched months before their rename still report their full watched count
  afterwards. Consolidation DOES retire duplicate show entries (the old episode ratingKeys 404
  afterwards) — see the confirm gap below.

## Three gaps the sweep exposed — all fixed (2026-08-17)

1. **`confirm` assumed a stable ratingKey; consolidation legitimately changes it.** Merging a show
   Plex held as TWO split entries retires the duplicate entry and its episode items, so the
   original key 404s while the file stays correctly matched (~6.5k items). `confirm` now indexes
   THIS run's discover snapshot by path and accepts an item at the exact target path whose ids
   match the ones the canonical name embeds, recording `reason: 'reassociated'`. That is a
   SHARPER check than the old one, not a weaker one — it distinguishes a merge from a genuinely
   lost file, which a bare ratingKey test cannot. A vanished key with nothing at the target now
   waits out the grace window before failing loud (the bytes were checksum-verified at apply
   time, so a missing Plex item is a matching problem, not data loss). Costs zero extra Plex
   calls — discover already walked the live library at the top of the same run.
2. **Our own `.plexmatch` blocked later renames for the same show.** `buildPlexmatch` emits
   identity lines only (never `ep:` hints), so a byte-identical file cannot pin a filename;
   `verify` now recognises one as ours and lets the rename through. A DIVERGENT `.plexmatch`
   still blocks, which is the protection that rule was actually written for.
3. **Release-layout subtitles were left behind.** `planSidecars` only ever saw flat siblings, so
   the `Subs/<media stem>/2_eng.srt` trees releases ship were orphaned when the video moved
   (~4.4k files). `planNestedSubtitles` handles both attributable layouts — a file NAMED for the
   media keeps its suffix chain verbatim (`.idx`/`.sub` pairs), and a file declaring a language
   inside a folder tied to the media becomes `<newStem>.<lang>[.modifier].<ext>`. A name with no
   language we recognise (`11_Français (Canadien).srt`) is still left behind and reported: the
   engine reports rather than guesses, always.

## Case-only sidecars deadlocked apply (2026-08-19)

Four items (3 Venture Bros, 1 Simpsons) soft-skipped with `sidecar target appeared since
verify` on every run for days. All four were case-only media renames (`Any Which Way But
Zeus` → `but Zeus`) whose `.eng.srt` needed the same case fix.

`verify` was right: its sidecar-collision pass skips a move whose `pathKey(from) ===
pathKey(to)`, because on a case-insensitive share those are one file and there is no
collision. `apply`'s moment-of-truth re-check then re-tested the same sidecars with a bare
`fs.stat(localTo)` and no such exemption — the share resolved that path back to the SOURCE
file, so apply concluded a target had appeared and soft-skipped the whole item. Forever:
nothing about the next run differs. The media file's own check never had this bug (it has
carried `!verify.caseOnly` all along), and the op-builder already computed per-sidecar
`caseOnly` and picked the right strategy, so the entire downstream pathway was correct —
only the gate in front of it disagreed. apply now applies the same exemption.

Worth noting for anything similar: **a check that opens the door must use the same equality
the checks behind it use.** `pathKey` exists precisely because these shares fold case; a raw
path comparison or a bare `stat` anywhere in a gate is the bug shape to look for.

The regression test needed the in-memory disk to actually behave like the share, so
`makeMemFs` gained a `caseInsensitive` option (see Testing) — without it the test passes on
the broken code, because an exact-string fs never reproduces the collision.

## Companion files: what moves with the media, and the attribution rule

Verified against the live library (2026-08-18) — every file type present is accounted for:

| Type | Count | Handling |
|---|---|---|
| `.mkv` / `.mp4` / `.avi` | 27.3k | the media itself |
| `.srt` | 4.5k | sidecar (7 subtitle formats supported: srt, ass, ssa, vtt, sub, idx, smi — a superset of what the library holds) |
| `.idx` + `.sub` | 32 + 32 | sidecar pairs; they ride along via the shared-stem rule, never re-interpreted |
| `.plexmatch` | 637 | one per show, written by apply |
| `.jpg` / `.nfo` | 27 | movie folders carry fixed-name assets (`poster.*`, `movie.nfo`, `theme.mp3`, …); anything else is left behind and reported |
| `.parts` | 24 | qBittorrent leftovers, kept for finished downloads too (see "Files that are still downloading"). Plex doesn't index them |
| `.DS_Store` | 4 | Finder noise; the cleanup script treats a directory holding only these as empty |

**THE ATTRIBUTION RULE (2026-08-18, learned the hard way).** A companion file may only
be claimed when something ties it to THAT media file: it is NAMED for the media
(`<stem>.eng.srt`, `<stem>.idx`), or it sits in a folder that ties it there
(`Subs/<media stem>/…`, or a flat `Subs/` beside a directory holding exactly one media
file). **A language code is never sufficient on its own.** The first cut allowed
language-only matching, which quietly handed every episode's subtitles to whichever
episode ran first in a season folder with one shared `Subs/` directory — 607 files landed
against the wrong episode, and their rightful owners lost theirs. Callers report the
single-media case via `soleMediaInDir`; `naming.test.ts` locks the regression in.

## Artwork continuity (2026-08-17)

Plex can retire a library entry and build a fresh one when a file's folder changes, which
reverts to the agent's DEFAULT artwork — that silently cost ~103 films their uploaded
posters mid-sweep. apply now records which poster/background is showing BEFORE it touches
a file; confirm re-selects the same image afterwards on whichever entry owns the file.
Two traps worth remembering, both of which produced silent no-ops before they were found:

- **Write through `plexPut`, never global `fetch`.** Plex serves a self-signed certificate
  that `fetch` rejects outright — all 152 writes in the first attempt failed.
- **Select by the PHOTO's `ratingKey`** (`upload://posters/<hash>`), not by its
  item-scoped `key` URL. Plex answers **HTTP 200** to the `key` form and changes nothing.

A candidate's URL embeds the owning ratingKey, which is exactly what changes when an entry
is recreated, so `artworkIdentity()` matches on the stable part instead. Best-effort
throughout: artwork is cosmetic, confirmation is not, so a failure here never fails a run.

**A poster that is put back is then locked (2026-12-15).** Selecting a poster does not lock it, so a
restored one could be replaced again by the next metadata refresh. `lockPosterByKey`
(`src/core/plex-posters.ts`) locks a film, show or season and skips an episode. A lock that fails is
a warning, like every other artwork step.

**Continuity must reach PAST the item being moved (2026-08-19).** For TV the moved item is
an EPISODE, and episodes carry no uploaded artwork at all (verified against Plex's own
metadata tree: uploads exist only for movies, shows, and seasons). The artwork an owner
curates lives on the SEASON and the SHOW, and those items are rebuilt too when their
folders change — so item-level continuity protected nothing on TV, and 478 hand-picked
season posters were lost before anyone noticed. apply now also captures the season's and
show's selections, and confirm restores them against the season/show as they stand AFTER
the move (their ratingKeys change as well, so the pre-move values must not be trusted).
Both are cached per run, so a 500-episode batch costs a couple of extra calls per show
rather than per file.

**Season artwork identifies itself differently.** A season's candidate is
`upload://posters/seasons/<n>/<hash>`, not the item-level `upload://posters/<hash>`.
Parsing only the item form made every season look unselected — a scan reported all 1,902
as broken with zero correct, which a control group of never-renamed shows disproved before
anything was written. If a scan ever claims 100% of anything is broken, check a group the
work never touched before believing it.

## One-time repair scripts (manual, dry-run by default, never scheduled)

- **`scripts/plex-rename-backfill-original-names.ts`** — fills `original-names.ndjson` from the
  apply ledger for files renamed before the record existed. Run once, before the first run of the
  identity check. Appends to that one file only, and is safe to repeat.
- **`scripts/plex-rename-backfill-subtitles.ts`** — re-unites subtitles stranded by pre-fix runs,
  using the apply ledger's own from → to record to know where each belongs. Copy → checksum →
  delete, same procedure as the workflow. Ran 2026-08-17: 3,984 moved, 0 failed.
- **`scripts/plex-rename-cleanup-leftovers.ts`** — clears the old release folders of bonus
  featurettes Plex never indexed, orphaned release artwork/nfo, and husk directories kept alive
  by a Finder `.DS_Store`. Cross-checks every candidate against the live discover snapshot so a
  Plex-indexed file can NEVER be touched, only enters non-canonical folders, and moves everything
  into the share's own `#recycle/plex-rename-cleanup-<stamp>/` rather than unlinking. Ran
  2026-08-17: 570 files (75.4 GB) recycled, 648 empty directories removed, 0 failures — the
  library went from 195 non-canonical top-level folders to 44.
- **`scripts/plex-restore-uploaded-artwork.ts`** — re-selects uploaded artwork Plex
  deselected on entries it recreated before continuity existed. Only ever switches TO an
  upload, skips items already showing theirs. Ran 2026-08-18: 144 posters + 12 backgrounds
  restored across 2,280 items, verified by re-reading the selection back from Plex.
- **`scripts/plex-select-newest-upload.ts`** — where an item carries SEVERAL uploads (the
  owner replaced a poster and Plex kept both), selects the most recently uploaded one,
  dating them from the files in Plex's own metadata bundle since the API exposes no date.
  Ran 2026-08-18: 19 titles corrected, including Alien, where the first restore had
  reinstated a 2023 poster over the 2025 replacement.
- **`scripts/plex-restore-season-artwork.ts`** — restores custom SEASON posters the sweep
  deselected. Ran 2026-08-19: 478 restored, 1,424 already correct, 0 failures.
- **`scripts/plex-rename-repair-missubbed.ts`** — re-homes subtitles the language-only bug
  filed against the wrong episode, using the original name the disambiguator preserved, and
  only when the rightful episode's media file is in the same directory. Ran 2026-08-18:
  34 re-homed, 0 ambiguous, 0 failures.

**What the remaining 44 are** (none are bugs): the multi-version duplicates the engine
deliberately never names (one Plex title, two files — a human picks the keeper), downloads still
inside the 7-day `PLEX_RENAME_MIN_AGE_DAYS` window, a handful of unattributable subtitle variants,
and three harmless non-media files (an `index.json`, a `.blake3` checksum, and one of the owner's
own shell scripts) that the cleanup correctly refused to classify.

## Undo + journal

`journal.ts`: per-run NDJSON, `JournalWriter` fsyncs every record (and the journal dir at
create); `analyzeJournal` classifies complete/aborted/unresolved for crash recovery.
`move.ts` holds the only two file-relocation primitives. `performVerifiedMove` is copy → verify →
finalize → delete-source (case-only renames swap the last two so the verified partial guards
the bytes). `performAtomicRenameMove` is the single same-share rename. `scripts/plex-rename-undo.ts`
(manual, never scheduled, dry-run by default, `--apply` to act) reverses completed ops
newest-first, each with the primitive its journal record names, treats every surprise as a loud
conflict (occupied original, divergent duplicate, hand-edited `.plexmatch`), and refuses when a
journaled mount is absent. It never touches the apply ledger: reprocessing an undone item is a
manual unstick, same doctrine as plex-language-undo.

## The checks (contracts.ts)

The `files`, `applied` and `confirmed` artifacts are at the "the ledger is readable" minimum.
**The `plan` and `verdicts` checks are REAL** (T574 pattern). The plan's check asserts every
rename row has a non-empty from and to, from ≠ to, a target under its target root (the file's
own library root, or the show's home root for a cross-share consolidation), and that no two rows
share a target. The verdicts' check asserts every eligible row has both local paths mapped under
configured shares, localFrom ≠ localTo unless the rename is case-only, verified bytes > 0, and a
well-formed sidecar list. Those are exactly the malformations apply would otherwise silently
skip. Each is checked when its stage commits its output and again before the next stage starts,
so a bad row fails loudly before any file is moved.

## Config (`config.ts`)

`PLEX_RENAME_PATH_MAP` (env-ONLY, no committed default: this repo is public and the share names
describe the owner's machine; with an empty map everything is `unmapped-path` and nothing can
mutate), `PLEX_RENAME_MIN_AGE_DAYS` (7), `PLEX_RENAME_MAX_PER_DAY` (30: the daily move quota via
the job_usage meter, owner-raised in .env as trust grows), `PLEX_RENAME_MAX_PER_RUN` (0: no per-run
cap; set it to make each trigger apply at most that many, with the daily cap still the ceiling),
`PLEX_RENAME_MAX_VOLUME_UTILIZATION` (92: the volume-overburden cap above),
`PLEX_RENAME_HEALTH_TIMEOUT_MS` (15000: the Plex health-probe budget),
`PLEX_RENAME_APPLY_ENABLED` (0: the probation gate. Flipping it is a deliberate .env edit and a
daemon restart through `scripts/safe-restart.sh`, never a dashboard click),
`PLEX_RENAME_CONFIRM_GRACE_DAYS` (14). Sections reuse `PLEX_MOVIE_SECTION`/`PLEX_TV_SECTION`.
Data dir routes through `resolveWorkflowDataDir` (the mandatory test guard).

## Probation plan (owner-decided)

With the code default (`PLEX_RENAME_APPLY_ENABLED` unset) the workflow runs DAILY report-only:
plans and verify verdicts accumulate on the dashboard and apply only rehearses. The owner's
install went through this probation before the 2026-08 sweep above. The flip to real applying
requires ALL of: (1) daily rename plans reviewed for a while and trusted, (2) the separate
`plex-library-guard` workflow (the independent deletion detector) landed and running, (3) every
NAS share in `PLEX_RENAME_PATH_MAP` mounted persistently on the Mini (the second share is often
NOT mounted; the `mount-keeper` workflow now keeps them up), (4) `PLEX_RENAME_APPLY_ENABLED=1`
set in `.env` and the daemon restarted through `scripts/safe-restart.sh`. The quota default
stays 30/day; the owner raises it in `.env`.

## Testing

Every stage's `run*()` takes injectable seams (Plex fetchers / `ReadFsSeam`/`WriteFsSeam` /
ledger readers / quota / `now()`) — tests never touch a live Plex or the real disk (`memfs.ts` is
the shared in-memory write seam; journals go to per-test temp dirs). `makeMemFs` is
exact-string by default; pass `{ caseInsensitive: true }` to make it fold case like the real
SMB shares, which is the only way a case-only rename test can fail on broken code. `naming.test.ts` is the
table-driven engine suite (real-library-shaped cases: anime brackets, Steins;Gate, loose movies,
date-based shows, specials, e100, collisions). Stage tests cover: snapshot re-marking (discover),
decision recomputation + collision downgrades + identity holds (plan), every verify ineligibility reason including
the mount-missing vs file-missing distinction and all three `.plexmatch` outcomes,
`move.test.ts`'s hook-before-effect ordering + checksum-mismatch + caseOnly ordering,
`journal.test.ts`'s torn-tail tolerance + unresolved classification, `apply.test.ts`'s rehearsal
/ mount-absent / quota / soft-skip / checksum-failure / once-ever / crash-reconciliation-matrix /
refresh-fallback coverage, `confirm.test.ts`'s four outcomes, and the undo script's
conflict-never-overwrite suite (`scripts/plex-rename-undo.test.ts`).
