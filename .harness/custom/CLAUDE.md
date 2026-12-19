# .harness/custom/CLAUDE.md — your project-specific harness instructions

This is the **customization overlay** for `.harness/CLAUDE.md`. Anything you add here loads automatically
(the pristine `.harness/CLAUDE.md` imports it with `@custom/CLAUDE.md`), and **harness upgrades never touch
this file** — so this is where your edits belong.

## Why this file exists — the overlay rule

The harness's own prose files (`.harness/CLAUDE.md`, `README.md`, and everything under `docs/`) are
**plugin-owned**: `implementation-harness:upgrade` refreshes them from the latest plugin version. If you
edit them in place, your changes collide with every future upgrade and force a manual reconcile. Instead,
put project-specific additions in the matching file under `.harness/custom/` — this tree **mirrors** the
harness layout (`custom/CLAUDE.md`, `custom/README.md`, `custom/docs/HARNESS.md`, …). The pristine files
then stay byte-identical to the plugin and upgrade cleanly, while your customizations ride along untouched.

(Scripts and config are NOT covered by this prose overlay — customize the loop via `config/harness.env`,
and if you need a script change, flag it to upstream into the plugin rather than hand-editing in place.)

Add your project's harness-authoring conventions, house rules, and reminders below.

<!-- Add your project-specific instructions here. -->

---

## Capturing ideas — the bare `/idea` command

This project keeps a deliberately **un-prefixed** `/idea` capture command (`.claude/commands/idea.md`) so the
same keystroke/macro works across every repo — mirror that bare filename in other repos rather than prefixing
it. It appends one JSON line to `tracking/IDEAS.jsonl`. Conversion to real tasks uses the
`harness-convert-ideas` skill (the former project-local `/local-jobs-convert-ideas` fork was
retired). Unlike the template default (a *committed* inbox), this project keeps `tracking/IDEAS.jsonl`
**gitignored** — raw ideas may reference private jobs, so they stay local (migrated from the pre-1.31.0
`tracking/IDEAS.md`, same privacy convention, 2026-07-07).

## Scoping a new or restructured workflow: name each stage's inputs and outputs up front

**Required when a task defines a NEW workflow or RESTRUCTURES an existing workflow's DAG** (adds,
removes or reshapes stages), for anyone scoping it: a person, or the `harness-add-to-backlog` /
`harness-convert-ideas` skills. Every stage is built with `defineStage({ inputs, outputs, run })`,
and the registry refuses to load a workflow that is not (see "Ports" in the root `CLAUDE.md`, and
`src/workflows/CLAUDE.md`). A mismatch between what one stage outputs and what the next takes in
stops the daemon from starting. So settle the data flow before the task's spec is finalized, and
record it, so a fresh builder gets it right the first time instead of guessing:

1. **The stages and the edges.** Each stage's job name and its `dependsOn`. Every edge must feed
   one of the consuming stage's inputs, and a stage that reads something from further back needs
   that edge too. A job name is unique across the repo, a job belongs to one workflow, and the
   workflow's own name must differ from every job name.
2. **Each new or changed stage's outputs.** For each one: the artifact key, the storage kind
   (`jsonArtifact`, `fileArtifact`, `dirArtifact`, `ledgerArtifact`, `inlineArtifact`), where it is
   written (normally under the workflow's `data/out/`, the only tree the dashboard will preview),
   and what its `check` has to catch. Every declared output must be committed on every run, so say
   what the stage does on a run with nothing new: a store it adds to over many runs is
   `cumulative: true`, anything else it leaves alone needs `ctx.output(p).unchanged(reason)`. A
   stage whose only product is a count or a verdict declares an `inlineArtifact`.
3. **Each new or changed stage's inputs.** For each one: the artifact key it takes and the direct
   dependency that outputs it. Say when it is a fan-in (`many: true`, fed by every dependency that
   outputs that key).
4. **The product stage,** when it is not the last one (`product: true` on that stage). The
   workflow page's Output section shows what that stage committed.
5. **The ledger, only for a stage that really keeps one** (an item loop that must not redo
   finished work, or a "have I already notified this?" log). For such a stage name:
   - the `work_items` item key and its grain (per show or per episode, per collection or per
     film). The grain is not cosmetic: a key that is too coarse or too fine can bring back a
     per-item external call, or break root selection for limited runs.
   - the fields of the success `detail`, which must say what THAT stage did for the item: the
     file it wrote (`detail.markdown`, or `detail.path` + `detail.format` for anything that is
     not markdown) or the value it found. Add `describeItem(detail, key)` when those fields are
     worth showing on the run page.
   - the lineage, when the stage's key differs from the stage before it: `rootKey` (and `from`)
     on its ledger writes, so a limited run can follow an item through.
   - whether a result can mean "nothing further to do for this item" before the last stage
     (`settles`), when the workflow is limitable.

   Ask for the loop to be written with `eachItem` (`src/engine/items.ts`), not by hand.
6. **Whether the workflow is limitable,** and if so which stage declares `inputKeys()` and what the
   keys are. `inputKeys()` runs in the daemon before any stage starts, so keep it cheap.
7. **Other workflows it reads from.** Name them in `after` on the manifest, so a run waits while
   one of them is still running.

**Capture this as an explicit section of the task's spec MD** (`.harness/tasks/TNNN.md`), alongside
`## Do` / `## Done when`: a `## Stages, inputs & outputs` section with a
`| Stage | Inputs | Outputs |` table in the style of the workflow folders' own `CLAUDE.md` files
(see `src/workflows/stocks-sync/CLAUDE.md`), followed by the ledger notes from point 5 for the
stages that have one. The same table then goes into the new workflow's own `CLAUDE.md`, which the
task must create or update.

Cross-reference the root `CLAUDE.md` rules by name; do not restate them. Do **not** ask a spec
for any of these, which no longer exist:

- A gate contract per edge. `produces` / `consumes` and the hand-written contract functions are
  gone. The gate on an edge is the input binding: the artifact's `check` runs when the producing
  stage commits it, and the engine confirms the consumer is handed what was committed in this run.
- A ledger row written only so the dashboard has something to list. The stage declares an output.
- "The first stage owns the per-item list."
- The manifest field `outputJob`. Use `product: true` on the stage.
- A choice of Inputs & Outputs panel. The run page has one, `StageIoPanel`, for every workflow.

When a spec points the builder at framework code, use today's paths: everything that runs a
workflow is under `src/engine/` (workflows import from `src/engine/index.js`), queries are in
`src/db/store/<domain>.ts`, and `src/core/` holds only what workflows share (`plex-client`,
`browser`, `services`, `notifier`, `recommender/`, `dates`), the scheduler and `types.ts`.

## How this project's backlog state is stored

The rules a loop-invoked builder must obey are in the root `CLAUDE.md` ("Autonomous build
harness"). This section is the detail behind them.

### Who writes what

- **`tracking/TASKS.json` is shell-owned.** The loop sets a task's `status` with a field-scoped
  `jq` edit that preserves every other field. An agent never edits `status` or any other field.
- **The owner's verdicts live in overlay files,** not in `TASKS.json`. The loop never writes
  them, and an agent must not hand-edit them. Each is a disjoint git path, so no writer conflicts.

  | Overlay | Shape | Set by |
  |---|---|---|
  | `tracking/reviews.json` | `id → { reviewed, at }` | the dashboard's reviewed toggle (`mark-reviewed.sh`) |
  | `tracking/human-done.json` | `id → { done: true, at }` | "Mark done" on a needs-human task (`mark-done.sh`). Done implies reviewed |
  | `tracking/manual-fail.json` | `id → { failed, reason, at }` | "Mark failed" on a done task (`mark-failed.sh`). A reason is required; `{ failed: false }` undoes it |

- **The harness backlog dashboard** (`.harness/dashboard/server.js`, its own launchd agent on
  port 4791) is the write surface. Its `POST /api/mark-{reviewed,done,failed}` endpoints shell
  out to `scripts/mark-*.sh`, which write the overlay atomically and commit and push it
  `[skip ci]` under the same mkdir repo lock the loop uses (`scripts/repo-lock.sh`), with fetch,
  rebase and retry. A failed push is a non-fatal warning. The product dashboard and API have no
  part in this: the product API never writes backlog state.
- **The loop reconciles overlays into status at pre-flight** (`reconcile_overlays` in `loop.sh`).
  human-done becomes `status=done`, so a needs-human blocker actually unblocks its dependents (the
  loop keys on status, not the overlay). manual-fail becomes `status=failed`, a terminal status
  the loop skips; it is not an automatic reopen. So the overlays are the owner's write surface and
  `TASKS.json` status is the reconciled truth.
- **A manual fail also corrects calibration.** The loop reads `manual-fail.json`: `policy.jq` /
  `pick_base` re-count the task as a failure for tier tuning, and `audit_gate` drops it from its
  `(layer × workType)` cell's confirmed-audited count, so that kind of work is built stronger and
  audited more. Design: `docs/designs/manual-fail-signal.md`.

### `status="blocked"` is the loop's own failure signal

It is distinct from the owner's `failed`, and it is not an overlay. When `block_task()` gives up
on a task (the agent reports `failed:blocked`, or `MAX_ATTEMPTS` is exhausted at the top tier), it
writes the `failed:blocked <id> — <reason>` worklog marker and calls
`set_task_status "$id" blocked` directly. The loop already owns `status`, so it needs no overlay.

`blocked` is terminal for selection: `task_blocked()` in `loop.sh` / `postflight.sh` checks
`status == "blocked"` first and falls back to the legacy worklog-marker grep for tasks blocked
before the status existed (never backfilled, so both paths are kept). Calibration did not change
with it: `policy.jq` already treats a `blocked: true` outcome row like an owner manual-fail, and
`audit_gate()` already required `.blocked == false`. The status is a visibility upgrade, queryable
on the dashboard the same way `failed` is.

### A task's `do` and `doneWhen` live in a Markdown spec

What to build and the bar for done are not strings in `TASKS.json`. They live in
`tasks/TNNN.md` under `## Do` and `## Done when`, referenced by the task's `spec` field (a
repo-relative path). A spec authored through `harness-convert-ideas` also opens with
`## Overview`: one or two plain sentences on the point of the task. Older specs have none and are
not backfilled.

`TASKS.json` keeps every other field (`status`, `dependsOn`, `gate`, `model` / `effort` /
`escalation`, `scope`, `tags`, `verify`, `design`), but not `reviewed`. The loop's prompt reads
the orchestration fields from JSON and appends the spec verbatim; the backlog dashboard inlines
each spec and renders it as markdown. Authoring a new task means a JSON object with a `spec`
field plus its `tasks/TNNN.md`, created in the same edit.

### Pair every chooser task with a review task

Whenever a task builds several options for the owner to choose between (toggleable styles,
strategy variants), author a paired `needs-human` review task in the same backlog edit. It
depends on the chooser task, records the owner's choice, and unblocks a follow-up that hardcodes
the winner and removes the toggle and the unused paths. Example chains: T099 / T113 / T116
(choosers) to T126 / T127 / T128 (reviews).

The same pattern covers any deliverable that needs a human sign-off before its dependents run,
such as a risky deletion of shared framework code. `gate` is strictly binary: `null` (buildable)
or `"needs-human"`. A third value, `"gate"`, once meant "the loop builds it, then a human reviews
it before dependents proceed", and was removed because `loop.sh` never selects a task with any
non-null gate, so such a task could be neither built nor marked done. Express "review this after
it is built" as a separate `needs-human` task that depends on the built one, and point real
successors at the review task.

## Bumping the base model (preserve calibration — migrate the ledger in lockstep)

When a new model ships and you switch the harness to it, the difficulty calibration in
`ledgers/outcomes.jsonl`/`ledgers/failures.jsonl` must be **migrated in lockstep**, or it is silently
lost. `scripts/policy.jq` maps each historic row's `(model, effort)` to a ladder **index** via `tidx`,
and **drops any row whose tuple isn't on the current ladder** (`select($s >= 0 and $f >= 0)`). So if
you change the ladder in `config/facets.json` but leave the ledger referencing the old id, every
historic row becomes `tidx = -1` → dropped → every `(layer × workType)` cell cold-starts from the
floor again.

Procedure (done for `claude-sonnet-4-6 → claude-sonnet-5`, 2026-07-01):
1. **Pin the FULL id.** From `claude-sonnet-4-6` on, model IDs are a **dateless pinned snapshot** (not
   an evergreen alias) — so `claude-sonnet-5` is the correct thing to pin (no `-YYYYMMDD`). Confirm the
   exact id from Anthropic's models doc; do not guess.
2. **Config:** update the `MODEL` default in `config/harness.env` + `scripts/loop.sh`, and the sonnet
   tiers in the `config/facets.json` `.tiers.ladder`. Leave the Opus ceiling + `policy.auditorModel`
   unless bumping those too.
3. **Migrate the ledger 1:1:** `sed 's/<oldid>/<newid>/g'` over `ledgers/outcomes.jsonl` +
   `ledgers/failures.jsonl` (and the gitignored `worklog/.failures.buf` so a pending flush stays
   consistent). Because the new model takes the SAME ladder positions, this preserves every cell's
   learned difficulty exactly. Leave worklog narrative (`*.md`) alone — it's historical record, not
   policy-consumed.
4. **Verify calibration is unchanged:** run `scripts/policy.jq` per cell against (old ledger + old ladder) vs
   (new ledger + new ladder); every cell's chosen start-tier must be identical. (It's a slightly
   *pessimistic* prior if the new model is stronger — safe; the ladder still escalates.)

## Known-but-deferred issues (review if they recur)

A running log of harness pathologies we've **seen at least once** and **consciously chose not to fix
yet** — usually because they're rare or only triggered by manual intervention. If you (Claude) hit
one again while working in or evaluating the harness, **flag it to the owner** with a pointer here
rather than silently working around it; a second occurrence is the signal to actually fix it. Add a
dated bullet when you defer something new.

- **2026-06-26 — A manual loop interrupt (Ctrl+C) can orphan a task whose work already merged.**
  *Symptom:* a task's code is on `main` and CI-green, but its `status` is still `pending` (the
  interrupt landed between the push and `mark_done`). The loop then re-selects it, the cold rebuild
  finds the feature already present so it produces only a worklog-only `[skip ci]` commit, and
  `wait_ci_green` never sees a CI run for that SHA → it times out (~`CI_TIMEOUT`s) and treats "no run
  appeared" the SAME as "CI failed" → revert + retry, **forever** (a `…build summary` → `Revert …`
  cycle, climbing the ladder until it falsely BLOCKS a task that's actually done). Two root causes:
  (a) an interrupt can leave a merged task in `pending`; (b) `wait_ci_green` returning *indeterminate*
  (no run / `[skip ci]`) is conflated with *red*. *Manual recovery (what we did):* stop the loop,
  confirm the work is on `main` + green, mark the task `done`, drop the bogus `ci-red` rows from the
  failure buffer, and add a clean `outcomes.jsonl` success row. *Why deferred:* only triggered by a
  manual Ctrl+C mid-task; not worth the complexity yet. *If it recurs:* consider (1) `wait_ci_green`
  treating indeterminate ≠ red, and (2) the loop detecting "this task's work is already on `main` →
  just `mark_done`" instead of rebuilding.
  **2026-07-07 — RESOLVED by the harness upgrade to plugin v1.29.0.** Adopting the pristine `loop.sh`
  brought its `[skip ci]` short-circuit: when the build commit is `[skip ci]`, the loop marks the task
  done immediately instead of waiting for a CI run that will never appear — closing the "worklog-only
  `[skip ci]` commit → `wait_ci_green` times out → revert forever" pathology described above. (The
  broader interrupt-window race is likewise covered by the pristine loop's overlay-reconcile + CI-
  indeterminate handling.)
- **2026-06-26 — ROOT CAUSE FOUND + FIXED: `mark_done`/`block_task` silently failed to commit
  `status=done` whenever `failures.jsonl` didn't exist.** The interrupt above was a *red herring* — the
  real reason tasks orphaned was a regression in the T-`failures.jsonl` change (commit `2226eb1`):
  `mark_done` did `git add "$BACKLOG" "$WORKLOG" "$OUTCOMES" "$FAILURES"`, but `.harness/failures.jsonl`
  almost never exists (failures are rare). `git add` fails **atomically** on a missing pathspec —
  staging **nothing** — so `git commit … || true` hit "no changes added to commit" and silently no-op'd.
  The `status=done` therefore lived ONLY as an uncommitted working-tree edit, which the next task's
  `cold_reset` wiped → **every** completed task since `2226eb1` orphaned (T214–T218), not just on
  interrupts (a clean run would orphan them too; the interrupt just made it visible — and the loop log's
  opening `no changes added to commit` line was the smoking gun). *Fix:* stage the always-present files
  first, then add `$FAILURES` only `if [ -f "$FAILURES" ]` (both `mark_done` and `block_task`). Verified
  in a scratch repo: the `mark done` commit now persists with `failures.jsonl` absent. **Do not recombine
  those `git add`s.** The interrupt-window race + `wait_ci_green`-indeterminate items above remain the
  only genuinely-deferred parts.
- **2026-06-29 — FIXED: usage-limit handling, CI-indeterminate≠red, supervise over-park, and dirty-tree
  block.** A session-limit hit on T254/T258 exposed a cluster of interacting bugs, all now fixed in
  `loop.sh`/`supervise.sh`/`harness.env`:
  - **`run_claude` missed an exit-0 usage limit.** It only classified a rate-limit when the CLI exited
    non-zero (`rc != 0 && RL_RE`), but the CLI often prints "You've hit your session limit · resets …"
    and STILL exits 0 — so the smart reset-aware backoff (`rl_reset_wait`, T265) was never reached and
    the loop fell through and EXITED. *Fix:* a tight `RL_HARD_RE` now classifies the unambiguous limit
    wording as rate-limited **regardless of exit code** (returns 10 → backoff); the broad `RL_RE` still
    only applies when the command also failed, so ordinary success output can't be misread.
    NB: the `rl_reset_wait` PARSER itself was never broken — it correctly parses
    `resets 7:30pm (Europe/London)` under real bash (the apparent "no match" was a zsh-vs-bash
    `BASH_REMATCH` artifact when testing interactively; loop.sh runs under `#!/usr/bin/env bash`).
  - **`wait_ci_green` conflated CANCELLED with RED** (the long-deferred item #1 above). It now reads the
    run's ACTUAL `conclusion` after watching: only `failure`/`timed_out`/`startup_failure`/`action_required`
    → red (return 1); `cancelled`/`skipped`/`stale`/no-run → **indeterminate (return 2)**. The caller
    branches on 0/1/2 and on indeterminate does **NOT revert** the pushed commit (it used to revert good
    work whenever a newer push concurrency-cancelled the run). Rough edge: an indeterminate result leaves
    the commit on `main` and soft-retries; a cold re-attempt may then hit an empty diff (the already-on-
    `main` pathology, deferred item above) — acceptable vs. reverting verified work.
  - **`supervise.sh` parked the FULL 5h15m window even on an early exit.** It now captures the loop's exit
    code and on a non-zero exit does a short `SUPERVISE_ERROR_BACKOFF` (default 300s) relaunch instead of
    the full interval — the loop now OWNS its usage-limit waits internally, so a non-zero exit is a crash,
    not quota exhaustion. (This was the real cause of "next cycle at 21:47" — supervise's fixed cadence,
    not the loop's backoff.)
  - **Dirty-tree startup refusal permanently blocked unattended runs.** A killed attempt leaves orphaned
    partial work; the startup guard then refused every future cycle (`exit 3`). New opt-in
    `LOOP_AUTORESET` (default **1** in `harness.env` for this dedicated checkout) auto-STASHES the dirty
    tree with a timestamped, recoverable label (`git stash list`) then hard-resets to `origin/$MAIN_BRANCH`
    so the loop can always start. Set `0` to restore the protective refuse-on-dirty behaviour.
  - **`structural_checks` discarded `LOCAL_DOD` output** (`>/dev/null 2>&1`), so a `tsc`/`test` failure was
    undiagnosable after `cold_reset` wiped the tree. It now tees to the gitignored `$WORKLOG/.local-dod.log`
    and logs the last 30 lines on failure. (The earlier `wait_ci_green` output is similarly worth capturing
    if it recurs.)
- **2026-06-30 — FIXED the REAL reason the loop exited on a usage limit: a `set -e` escape in the
  run_claude call sites (the 2026-06-29 "detect on rc=0" fix above was necessary but NOT sufficient).**
  `run_claude` internally does `set +e` (to read the claude pipe's `PIPESTATUS` without dying) then
  `set -e` to restore it — but `set -e` is a GLOBAL shell option, so by the time `run_claude` hits
  `return 10` it has re-enabled `set -e`, which **defeats the caller's leading `set +e`**. The call
  sites were `set +e; run_claude …; rc=$?; set -e` — and with `set -e` flipped back ON inside
  run_claude, the non-zero `return 10` triggers errexit and **kills `loop.sh` (exit 10) at the call,
  before `rc=$?` runs** — so the reset-aware backoff handler was never reached. supervise then saw a
  non-zero exit and did blind `SUPERVISE_ERROR_BACKOFF` (300s) relaunches that re-hit the limit
  immediately — the "5-minute retries forever" symptom. *Fix:* both call sites (builder ~`run_claude
  "$tmodel"` and auditor ~`run_claude "$am"`) now use **`rc=0; set +e; run_claude … || rc=$?; set -e`**
  — the `|| rc=$?` (an AND-OR list) is never exited-on by `set -e` regardless of run_claude's internal
  flipping, so rc=10 is captured and the handler runs. Verified with a minimal `set -euo pipefail`
  repro + an integration sim of the loop's structure (handler runs, script does NOT exit on rc=10).
  Now: a KNOWN reset ("resets 3:10pm (TZ)") → the loop sleeps until that time + `RL_BUFFER` (raised to
  **300s = 5 min**) and resumes itself, NOT supervise; an UNKNOWN/unparseable reset → exponential
  backoff capped at the new **`RL_EXP_MAX` (1h)** (decoupled from `RL_BACKOFF_MAX`=5h, which still caps
  a parsed wait since a real reset can be hours out). **Lesson:** a helper that toggles global `set -e`
  must be called with `|| rc=$?`, never `; rc=$?` — the latter is a latent errexit landmine.
- **2026-07-12 — FIXED: an over-broad `custom/sensitive-paths.txt` pattern silently blocked every task
  touching the `plex-language-fix` WORKFLOW (guard false positive).** *Symptom:* the pre-push guard
  tripped at rung 0 / attempt 0 with "sensitive path staged" — no code landed — on **every** task whose
  scope included `src/workflows/plex-language-fix/`: T464, T474, T499 (all → `failed`) and T500, T511
  (→ `blocked`). *Root cause:* the custom pattern `(^|/)plex-language-fix/` was meant to protect a
  personal scratch folder at the repo ROOT (`plex-language-fix/`, also gitignored), but `(^|/)` =
  "start-of-path **OR** a slash", so against the repo-relative paths `guard_clean` diffs, it ALSO matched
  `src/workflows/plex-language-fix/lib.ts` (via the `/` before it) — the legitimate tracked workflow.
  *Compounding miss:* `/implementation-harness-review-failed` misdiagnosed T499 as a "broad `git add`"
  and atomised it into T511–T517 — but T511 (the atomised slice) blocked **identically**, which is what
  finally proved the guard, not diff-size, was the cause. *Fix:* anchor the pattern to the repo root —
  `(^|/)plex-language-fix/` → `^plex-language-fix/`. The root scratch stays protected (that anchor + it's
  gitignored); the workflow's own `data/` subfolder stays blocked by the base guard's `(^|/)data/`.
  *Recovery:* reset T500/T511 `blocked`→`pending` and neutralised their `failed:blocked` worklog markers
  (so `task_blocked()`'s fallback grep re-eligibilises them); T464/T474/T499 left `failed` (superseded by
  T511–T517, which now build fine). *Ledger cleanup:* removed the 4 `guard-tripped` false-block rows
  (T474/T499/T500/T511) from `ledgers/outcomes.jsonl` + `failures.jsonl` so the config bug doesn't read
  as difficulty in the `job/{refactor,config,migration}` calibration cells. **T464 was NOT the guard** —
  its block was a genuine scope-too-narrow problem (`kind:"agent-blocked"`, "required CLAUDE.md doc
  updates not in scope"), a real signal, so its rows were KEPT. *Lesson:* when adding a
  `sensitive-paths.txt` pattern, run
  `.harness/scripts/loop.sh --guard-selftest <a-legit-file-sharing-the-name>` to confirm it isn't a false
  positive — the tool exists for exactly this, and would have shown `BLOCK` on `src/workflows/plex-language-fix/lib.ts`.
- **2026-07-12 — a file-MOVING task silently stale-scoped a pending task authored before it (T468 split →
  T500 block).** *Symptom:* immediately after the guard fix above, the loop blocked **T500** ("Cache tmdb
  reads") with "scope lists `src/workflows/movies/stages/franchise-gaps.ts` which does not exist". *Root
  cause:* the movie-workflow split (T468) had since MOVED `franchise-gaps.ts` from `movies/` →
  `missing-movies/`, and T500 (authored in the earlier caching batch, before the split landed) still listed
  the old path in its `scope` + spec. The agent correctly refused to build against a non-existent file —
  but only discovered it at build time. This is a GENERAL hazard: **any task that moves/renames/restructures
  files invalidates the `scope` of every pending task that references the moved paths**, and nothing
  re-scans for it automatically (`check-task-scope.sh` lints spec-prose-vs-scope, not file EXISTENCE).
  *Fix:* corrected T500's `scope` + `tasks/T500.md` to the new `missing-movies/stages/franchise-gaps.ts`
  path and reopened it; cleaned its environmental scope-block ledger rows (not a difficulty signal).
  *Lesson / follow-up:* after building a move/rename/restructure task, sweep pending tasks for now-missing
  scope paths — e.g. `jq -r '.tasks[]|select(.status=="pending" and .gate==null)|.id as $i|.scope[]?|select(endswith(".test.ts")|not)|"\($i) \(.)"' TASKS.json | while read i p; do [ -e "$p" ] || echo "STALE $i $p"; done`
  (test files are exempt — they may not exist yet). *Also this run:* manually killing the loop mid-build
  had orphaned **T512** (built + CI-green at 8a49797 but never `mark_done` — the known 2026-06-26 orphan
  pathology); reconciled it to `done` after confirming the work + CI landed.
- **2026-07-15 — housekeeping: the root-level `plex-language-fix/` personal scratch folder (protected by
  the guard fix above) moved to `.scratch/plex-language-fix/`.** Not an incident — the owner asked to
  generalize the ad-hoc root scratch folder into a reusable `.scratch/` home for future personal/
  non-public content, instead of adding a new `.gitignore` + `sensitive-paths.txt` entry per folder.
  Updated in lockstep: `.gitignore`'s `/plex-language-fix/` rule → `/.scratch/`; `custom/sensitive-paths.txt`'s
  `^plex-language-fix/` pattern → `^\.scratch/` (still anchored to the repo root, so it still does NOT match
  the legitimate tracked `src/workflows/plex-language-fix/` workflow — same reasoning as the 2026-07-12 fix
  above, just re-pointed at the new path). If you're reading the 2026-07-12 entry above and looking for
  `plex-language-fix/` at the repo root, it's now at `.scratch/plex-language-fix/`.
