# CLAUDE.md: src/workflows/

The rules every stage follows. The root `CLAUDE.md` has "How to add a job" and "Ports"; each
workflow folder has its own `CLAUDE.md` with a table of its stages, their inputs and their
outputs. Keep that table true when you change a stage.

## ✅ Stages use ports

A stage declares what it reads and writes with `defineStage({ inputs, outputs, run })` (imported
from `src/engine/index.js`), and the engine passes its inputs in, records its outputs, and checks
both. Worked examples by shape: `mount-keeper/` (one stage, an inline output), `places/` (a
chain), `tv-recs/` and `movies/` (fan-out and fan-in), `perfumes/` (an item pipeline built on
`eachItem`, whose last stage joins two different inputs), `plex-rename/` (data that travels in
the ledger). See "Ports" in the root `CLAUDE.md` for the rules and the guarantees. In short:

- Artifact types live in the workflow's `contracts.ts` (`jsonArtifact`, `dirArtifact`,
  `ledgerArtifact`, `inlineArtifact`, …): the key, a `check(value)`, and `items(value)` for
  display.
- An input binds to the direct dependency that outputs the same artifact key. Reading something
  from further back means adding that edge to the manifest.
- Every declared output must be committed every run. Mark a store that grows across runs
  `cumulative: true`; otherwise an output that was not written this run fails the stage.
- Never write a ledger row only so the run page has something to show. Declare an
  `inlineArtifact` output instead.
- Every shipped workflow is on ports, and the registry refuses one that is not.
- A workflow's `name` must differ from the name of every job, its own stages included
  (`mount-keeper` runs `mount-keeper-check`). A clash stops the daemon from starting.
- A job belongs to exactly one workflow. To reuse logic across workflows, share the function, not
  the job.

## ✅ Every edge carries data, and every stage declares its outputs (non-negotiable)

Enforced when the registry loads (the daemon refuses to start) and again by
`src/core/gate-coverage.test.ts`:

- A stage with no declared `outputs` is rejected.
- Every `dependsOn` edge must feed one of the consuming stage's inputs: an edge that carries no
  data is an error.
- The check an artifact type declares runs when the producing stage commits its output: a value
  that fails is never written. Before the consuming stage starts, the engine confirms that what
  it is about to hand over is what the producer committed in this run. That is the gate. Give an
  artifact a real check when there is something to get wrong (see `plex-rename/contracts.ts`,
  whose plan and verdict checks sit in front of the stage that moves files); "has the expected
  shape and is not empty" is the minimum. Build the result with `fromChecks`, which keeps the
  per-expectation labels the gate page shows.

## ✅ What every stage does

- **Safe to re-run.** Stages retry and can be run by hand. Guard with "skip if already done".
- **A real `description`.** A paragraph saying what the stage does step by step, what it reads and
  writes, and anything notable (rate limiting, retries, idempotency). It renders on the job's page
  and on every run of the job. Plain prose only, since it sits inside a `<p>`.
- **No workflow-level properties.** A job has no `schedule`, no `enabled` toggle, no
  `instructions` and no run-now. Those live on the workflow. Setup notes go in the README.
- **A realistic `timeoutMs`,** so a hang is killed and not left for ever.
- **Secrets from `process.env`.** The child inherits the daemon's environment. Never hardcode.
- **Progress per item.** An item loop logs an `i/N` line and calls `ctx.progress(i/N*100)` as each
  item finishes, with the number it will really attempt this run as the denominator. The
  workflow's own bar only steps when a whole stage finishes.

### Log verbosely

Prefer the most verbose logging you can get away with. Log lines are trimmed after six weeks, so
storage is not a concern. `ctx.log()` is
the whole visibility story, so a run page should tell the full story without anyone reading the
code:

- what the stage is about to do, and the config, paths and inputs it is using
- each meaningful item as it is processed, not just totals
- every decision (skips, merges, dedupes, retries, fallbacks) and why
- a detailed final summary: totals, per-category breakdowns, notable items, where output was
  written, the validation result

Use the levels (`info`, `warn`, `error`) so the dashboard can colour them. Prefer `ctx.log` to
`console.log`.

## ✅ Write item loops with `eachItem`

`eachItem` (`src/engine/items.ts`, exported from `src/engine/index.js`) is the loop for a stage
that works through a list:

```ts
eachItem(ctx, jobName, items, { key, title, maxAttempts, from?, root?, limit?, save? }, handler)
```

In order, it:

1. leaves out items outside a limited run's roots
2. skips items the ledger says are done
3. attempts each one with an `i/N` log line and progress
4. records what the handler returns as the item's detail
5. records a thrown error as a failed item, counts the attempt (one per run, however many
   times the stage is retried in it), and carries on
6. keeps the diagnostics of a thrown `ItemFailure(message, detail)` on the failed row
7. stops gracefully on `softStop(reason)` or a `SoftStopError` (a service's `QuotaExceededError`
   is one, so it needs no handling)
8. fails the run at once on a `FatalStageError` (a revoked key, depleted credits)
9. throws at the end if any item failed

The handler writes the item's data before returning. For one shared file, pass `save` and the
marks are held until a save covers them. A stage that re-records a whole snapshot every run uses
`snapshotLedger`.

Only the four perfumes stages use `eachItem` so far. Move another stage onto it when you are
changing it anyway. A stage that still has a hand-written loop must do the same things itself,
above all the last one:

**An item-loop stage fails its own run if it failed any item this run.** One bad item must not
stop the loop from attempting the others, so a failed item is recorded and the loop carries on.
But at the end, if any item failed, the stage throws (`if (failed > 0) throw …`). That marks the
run `failed`, stops the stages after it and uses the retry budget; a retry, or the next run,
skips what is done and picks up at the failures. A quota or rate-limit pause is not a failure: it
is a soft stop (`skipped`), the stage returns normally, and the next run resumes.

## ✅ Save, then mark done

A stage that adds each item's result to one file the next stage reads must not mark the item done
before that file is saved. Killed in between, the item would be "done" for ever and never reach
the next stage. Save per item first, or hold the marks back with `createCheckpoint`
(`src/engine/checkpoint.ts`; the places stages do, flushing in a `finally`) or `eachItem`'s `save`
option. When re-saving a file that may already contain an item (a re-run after a kill), merge by
id and do not append. Write hand-off files with the helpers in `src/engine/fsjson.ts`, which write
atomically, never a bare `writeFileSync`.

## ✅ The ledger is for idempotency

A stage that processes many items records each outcome in `work_items`, keyed by
`(jobName, itemKey)`, through `isWorkItemDone`, `markWorkItem` and `workItemCounts`
(`src/db/store.js`). A re-run skips an item that is done: `success`, manually `ignored`, or
`failed` past `maxAttempts`. Do not use ad-hoc "skip if it is already in the JSON file" checks.
Counting an item that used up its attempts as done is deliberate: some items can never succeed
(a saved place that has closed, a perfume with no page), and the owner decided in December 2026
that such an item must not mark every later run as a problem. A run that only has given-up
items left settles as usual.

An item's attempts are counted one per run, not one per try: a stage that is retried within a
run tries its failed items again without using up their budget, so "up to four attempts" means
four separate runs. A hand-written loop gets the number from `nextItemAttempt(jobName, itemKey)`
(`eachItem` does it for you).
The mechanics (per-run snapshots, lineage, limited-run selection, stuck and ignored items) are in
`src/db/CLAUDE.md`.

- **Filter by `ctx.rootAllowed(root)`.** Every stage filters its work list through it. On an
  unlimited run it is always true, so nothing changes. `eachItem` does this for you.
- **Pass lineage when the key changes.** Stages that all key by the same id need nothing. A stage
  that changes the key or fans out passes `rootKey` on its marks (places enrich and llm pass
  `rootKey: cid` because they key by `place_id`), and `from: { job, key? }` when it turns one
  ledger item into another. Without lineage a derived item becomes its own root and is silently
  skipped under a limit.
- **A stage with no per-item work has no ledger.** It declares an output and never writes a row
  just to be listed.

### The notification-log variant

Some workflows have no static input list: they discover their inputs live each run (the Plex
audits re-read the library and re-check TMDB every time). Such a workflow declares no
`inputKeys()`, so it is not limitable, and its scan and check stages recompute fresh every run.
Idempotency then lives only in the final stage, which uses the ledger as a "have I already
notified this?" log: it keys each actionable result (`missing-tv-seasons` uses `<id>::S<n>`),
treats rows not yet `success` as newly detected, announces just those, and marks them done in the
same call, so each is announced exactly once. Record rows only for actionable items. Use this shape
when the work is a periodic audit or alert, not a build.

## ✅ Tell the owner through `ctx.announce`, and only with content

A stage never sends a push itself. When it has something the owner would want to read, it calls

```ts
ctx.announce({ title: '2 new seasons', body: 'Futurama S8\nBridgerton S4' }, () => {
  for (const s of news) markWorkItem(NOTIFY_JOB, keyOf(s), 'success', { detail });
});
```

- The body is the news itself, one thing per line, readable without opening the dashboard. "The
  workflow finished" is not news.
- Put the ledger marks in the second argument. They are saved together with the message, so an item
  is never marked as told without the message existing, and never told twice.
- The message goes out when the run ends, as part of the run's one push, and is sent again later if
  that fails. `priority` (`default`, `high`, `urgent`) and `tags` are optional.
- Do not announce failures. Throw, and the framework reports it, once and then weekly.
- Test a stage's function with `announcingContext(sent)` from `src/engine/testing/announce.js`, which
  collects what is announced.

## ✅ A ledger row's `detail` must say what the stage did to the item

When a stage keeps a ledger, each successful row's `detail` says what that stage did for the
item, not just which item it is. A detail of `{ name }` alone reads on the run page as if the
stage did nothing.

- A stage that writes a file per item records the file: `detail.markdown` for markdown, or
  `detail.path` plus `detail.format` for anything else. That is what lets the dashboard open it.
- A stage that finds a value records the value (`perfumes-find-url`'s `{ name, url }`).
- Give the stage a `describeItem(detail, key)` when those are worth showing as fields on the run
  page. Without one the row shows `detail.name`.

`eachItem` records whatever the handler returns as the detail. Nothing checks this mechanically.

Pass your natural absolute path. `markWorkItem` stores `detail.markdown` and `detail.path`
relative to the workflows root, so a folder rename cannot strand ledger rows (it once did, for
about 500 rows). Never hand-construct or compare against a raw absolute `data/out/` path.

Keep output files under the workflow's `data/out/`: the API only serves files from that tree.

`data/out` is also what "Clear output data" empties (into `data/archive`, see
`src/api/CLAUDE.md`), together with the ledger. So a stage that pays for each item must not
rely on either to know what it has already paid for: after a reset every item looks new. Keep
what a paid call returned in a folder of the workflow's `data/` that is not `out`, and look
there before paying again. `places/kept.ts` is the worked example.

## ✅ What appears in a workflow's Output section

Nothing needs wiring. The section shows what the product stage declares as outputs, as artifact
cards, and, if that stage keeps a ledger, its `success` rows under them with a View button. So a
one-stage workflow that writes one report declares it as an output and is done. It must not write
a per-run or per-week ledger row just to appear there.

The product stage is the last stage unless another is marked `product: true` on its `defineStage`
(`plex-rename-apply`, `plex-posters-record`), for a workflow that ends with a stage that only
announces something now and then. The manifest's old `outputJob` field is gone.

To render a file as something other than markdown, record `detail.format` and `detail.path`. The
forms and how to add one are in `src/api/CLAUDE.md` and `dashboard/CLAUDE.md`.

## ✅ A stage that can finish an item early declares `settles`

If a stage can decide that an item needs nothing more, and the last stage of the workflow only
records the items it actually changed, that item never gets a row in the last stage. A limited
run (`{"limit": N}`) then sees it as unfinished for ever, picks it every time and does nothing.
Give the deciding stage `settles: (detail) => boolean` on its `defineStage`: true when its
recorded result means no later stage has work for the item.
`plex-language-fix/stages/evaluate.job.ts` and `plex-rename/stages/plan.job.ts` are the examples.

## ✅ A root-stage job with `inputKeys()` must declare `inputKeysService`

Any job that declares `inputKeys()` to feed a manual run limit names the service its input keys
query through, in the `inputKeysService?: string` field on the job. It is a claim that the job
queries the live external source (a Plex library scan, a GitHub API call, a DynamoDB table scan,
a local filesystem walk) and never reads back its own earlier `work_items` output.
`src/core/root-inputkeys-service.test.ts` fails the suite when a job declares `inputKeys()`
without naming a real, registered service. Worked examples (each under its workflow's `stages/`):
`perfumes/stages/find-url.job.ts` (`'dynamodb'`), `places/stages/resolve.job.ts` (`'fs'`),
`plex-language-fix/stages/discover.job.ts`, `plex-profiles/stages/build.job.ts` and
`plex-rename/stages/discover.job.ts` (`'plex'`), `projects-sync/stages/github-sync.job.ts`
(`'github'`).

`inputKeys()` runs in the daemon before any stage starts, so keep it cheap where you can.

## ✅ A discovery walk that could not read everything must not prune

A stage that re-records a snapshot and then deletes the rows it did not see (`pruneSnapshotRows`)
must skip the prune, and fail the run, when any part of its walk errored. Those rows are missing
because the source did not answer, not because the items are gone. `plex-rename` discover is the
worked example.

## ✅ Calling a paid or rate-limited API

- **Go through a service.** An external dependency used by more than one job is a
  `ServiceDefinition` in `src/services/`, called with `callService(name, fn)` from
  `src/core/services.ts`. That coordinates rate limits and quotas across every job process. See
  `src/services/CLAUDE.md`.
- **A hit quota is a soft stop.** `callService` throws `QuotaExceededError` at a day or month
  ceiling. Catch it (or let `eachItem` do so), leave the item un-done, and return normally; the
  next run resumes.
- **A permanent failure is not.** Before soft-stopping on any provider error, call
  `isPermanentProviderFailure(err)` and `throw` when it matches. A drained prepay balance, a
  revoked key or a suspended account never heals, and Google returns it through the same HTTP 429
  as "slow down". `places-enrich` and `enrich-with-llm` are the worked examples.
- **One governor only.** If a paid call goes through a service, the service quota is the single
  source of truth. Do not also stack a per-job `job_usage` cap on the same calls: it shadows the
  service's soft stop and double-meters.

### Spend caps without a service

For a metered call that is not routed through a service, enforce per-day and per-month caps with
the `job_usage` meter (`recordUsage`, `capStatus` in the store). Call `recordUsage(jobName)` once
per real action, check `capStatus(jobName, dailyCap, monthlyCap)` in the loop, and stop gracefully
when `!allowed`. The usual daily cap is the monthly cap divided by 10, so manual re-runs do not
blow the month. A daily-scheduled job uses monthly divided by 30 (`DAILY_SPEND_DIVISOR` in
`src/services/lib.ts`), so a full month of daily runs exactly fits. Caps live in the job's config
and can be overridden from env.

### Scraping

A job that drives a real browser launches through `launchPersistentBrowser`
(`src/core/browser.ts`) with the shared profile (`defaultChromeProfileDir`), and paces its
requests, ideally through a service. Rate-limit any heavy external call inside the job and make
progress observable. Details: `src/core/CLAUDE.md`.

## ✅ Files and paths

- **Resources are job-local.** A job's input and output data lives in its own `data/` folder next
  to the code (`src/workflows/places/data/{raw,out}`), which is gitignored through
  `src/workflows/**/data/`.
- **Compute the data dir through `resolveWorkflowDataDir`.** Every workflow `config.ts` does
  `const dataDir = resolveWorkflowDataDir(resolve(here, 'data'))` (`src/config.ts`). It returns
  the real folder in production and a per-process temp folder under test. Without it, a stage
  test that calls its `run*()` function overwrites the owner's real output with fixtures, which
  went unnoticed for a long time and showed up as an empty Output section after a test run. A job
  with its own out dir (the vercel job) wraps it the same way. The check is behavioural: the full
  suite must leave every real `data/out` file's mtime unchanged.
- **No absolute paths to other folders on the machine.** Config, template and resource files live
  in the project and are resolved relative to the job dir (`resolve(here, '…')`), overridable from
  env where a path might legitimately vary (`PERFUMES_TEMPLATE_PATH`). A bare `/Users/...` in
  tracked job code is a bug.
- **Anchor path resolution at the workflow root,** so `config.ts` and `data/` stay at the root and
  not in `stages/`.

## ✅ Layout

Shared files sit at the workflow root (`*.workflow.ts`, `contracts.ts`, `config.ts`, `types.ts`,
helpers, any template, `data/`). Per-stage code sits in a flat `stages/` folder: one
`<stage>.job.ts` (the `defineStage` that maps ports onto the impl), its `<stage>.ts` impl (which
takes a plain `JobContext` plus path options, so it can be unit-tested without the engine) and
`<stage>.test.ts`. A stage imports root-level modules one level up (`../config.js`) and framework
code two more (`../../../engine/index.js`, `../../../core/…`, `../../../db/store.js`); sibling
stages are `./`.

Jobs are discovered recursively, so adding a stage means dropping its files in `stages/` and
adding the member to the manifest. Test a ports stage with `makeTestContext(def, { inputs })`
from `src/engine/testing/context.ts`.

A top-level `src/workflows/*.job.ts` is gitignored. For a new private multi-file workflow, create
`src/workflows/<name>/` and add that line to `.gitignore`. Never `git add -f` a private job.
