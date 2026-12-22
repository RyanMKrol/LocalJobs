# CLAUDE.md: src/db/

One SQLite file (`data/jobs.db`, WAL mode, 5 second busy timeout) opened by the daemon and by
every job process at once. `schema.sql` is the fresh-database shape, `index.ts` opens the
connection and runs the migrations, and every query lives under `store/`.

## Rules

### All SQL goes through the store

`store.ts` is a barrel with no logic (`export * from './store/<domain>.js'`), so every symbol is
importable from `../db/store.js`. Add a query to the matching domain file, never inline at a call
site.

| File | Holds |
|---|---|
| `store/lib.ts` | Shared path helpers (`toStoredPath`) |
| `store/jobs.ts` | Job definitions |
| `store/runs.ts` | Member runs, run logs, the global log feed |
| `store/workItems.ts` | The per-item ledger, lineage, stuck and ignored items |
| `store/usage.ts` | The per-job spend meter (`job_usage`) |
| `store/workflows.ts` | Workflow definitions, workflow runs, the progress roll-up, framework logs |
| `store/services.ts` | Service definitions, the rate and quota meter, consumers, the response cache |
| `store/spotify.ts` | The Spotify play log (`spotify_plays`) and the albums in it (`spotify_albums`) |
| `store/admin.ts` | The stale-override audit, output reset, definition deletes, every retention query, deleting a display-only ledger |
| `store/notifications.ts` | What stages announced and which pushes are still to be sent, the problem each workflow was last pushed about |
| `store/artifacts.ts` | `run_inputs` and `run_artifacts`: what each stage was handed and committed, per run |

### A transaction that reads before it writes must be `.immediate()`

better-sqlite3's default transaction is deferred: it starts as a reader, and if another process
commits before its first write, the upgrade to a writer fails at once with "database is locked".
That is `SQLITE_BUSY_SNAPSHOT`. Waiting cannot fix a stale snapshot, so the busy timeout does not
apply. `db.transaction(fn).immediate()` takes the write lock up front, where the timeout does
apply. `markWorkItem`, the service rate-limit reservations and the schema migration all do this.
`concurrent-writers.test.ts` hammers the ledger from five processes to keep it true.

### Schema bootstrap must never reference a migration-added column

`openDb()` runs `db.exec(schema.sql)` first, then the additive migrations. On a fresh database
`schema.sql`'s `CREATE TABLE` already has every column, so an index on a new column works. On an
existing database the column only arrives with a later `ALTER TABLE`, so the same bootstrap index
throws `no such column` and the daemon crash-loops at startup. That happened once.

So `schema.sql` must not create an index or constraint on a column that a migration adds. Put the
index inside the migration, after its `ALTER TABLE` (`migrateRunLimitLineage` is the example: it
adds `root_key`, backfills, then creates `idx_work_items_root`). A new column goes in both places:
`schema.sql` for fresh databases and an additive `ALTER TABLE` in `index.ts` for existing ones.

The unit suite always starts from a fresh scratch database and cannot catch this on its own.
`migrate-existing-db.test.ts` runs the real `openDb(path)` against a seeded old-shape database.
(`openDb(dbPath?)` takes a path only so that test can drive it.)

### Migrations must be additive and safe to race

A migration first runs in whichever process opens the database next, quite possibly a child under
an old daemon, and several children can open it at once. See `migrateEngineV2` (one
`BEGIN IMMEDIATE` transaction, guards evaluated inside it) and `migrate-concurrent.test.ts`.

### Datetimes

SQLite datetimes are UTC strings without a trailing `Z`. The dashboard appends `Z` when parsing.
Preserve that.

### Tests never open the production database

`npm test` points `LOCALJOBS_DB` at a scratch file. A direct run (`tsx --test src/x.test.ts`) sets
no such variable, and once leaked test-fixture workflows into the live dashboard. `src/config.ts`
now guards it: `isTestEnv()` detects any test invocation (`LOCALJOBS_TEST=1`, `NODE_TEST_CONTEXT`,
a `--test` argument, or a `*.test.ts` / `run-tests` entry in argv) and `resolveDbPath()` then
redirects to a unique scratch database with a warning. Never hardcode `data/jobs.db` in a test.

A script run from a git worktree opens that worktree's own, empty database. Anything meant to
look at or change the live `data/jobs.db` must be run from the main checkout.

## Tables

`jobs`, `runs`, `run_logs`, `work_items` (with `root_key` / `parent_key` lineage),
`work_item_runs`, `run_artifacts`, `run_inputs`, `job_usage`, `workflows`, `workflow_jobs`,
`workflow_runs` (with `run_limit`, `selected_roots`, `resumed_from`), `workflow_run_logs`,
`notifications` (messages saved before they are sent), `workflow_problems` (one row per workflow
with an unfixed problem), `services`, `service_usage`, `service_consumers`, `service_cache`,
`spotify_plays` (the one table that holds a workflow's own data: it cannot be rebuilt, so no reset
or retention sweep may touch it), `spotify_albums` (each album's type and track list, looked up once
by the poll; it can be fetched again).

## Who writes what

The daemon is the sole writer of run state: `runs`, `run_logs`, `workflow_runs`,
`workflow_run_logs`, progress. A child reports those as NDJSON events on stdout and the daemon
records them. A child writes its own work directly: the ledger and its per-run attribution
(`markWorkItem`), plus the service meters and cache (`callService`).

## Runs

- A member `runs` row carries `status` and `outcome_reason` (the machine-readable why: see
  `src/engine/CLAUDE.md`), `cycle`, `queued_at_ms` / `started_at_ms` / `finished_at_ms` and
  `gate_ms`. A workflow run records `end_reason` and `cycles`.
- Any "latest run per stage" query orders by `(started_at, rowid)`, as `listRunsForWorkflowRun`
  does. `started_at` has one-second granularity, so during fast cycling an earlier cycle's settled
  run and the current cycle's fresh `running` run can share a second. Without the `rowid`
  tiebreaker the dashboard picked the stale one and the status flickered.
- Workflow progress is rolled up, never set by hand. `rollUpWorkflowProgress` counts completed
  stages over the member count in `workflow_jobs`: a member in a terminal state counts 1, anything
  else 0, with no partial credit. Four stages step 0, 25, 50, 75, 100. `setProgress` calls it
  whenever a member emits progress or settles. Use it, not `setWorkflowProgress(settled/total)`.

## The ledger (`work_items`)

One row per `(job_name, item_key)`, cumulative, with no link to any run. It is for idempotency: a
re-run skips an item that is done. An item is done (`isWorkItemDone`) when it is `success`,
manually `ignored`, or `failed` past its `maxAttempts`. The functions stages use are
`isWorkItemDone`, `markWorkItem` and `workItemCounts`. The rich output goes to the job's `data/`
files; the ledger only tracks what is done. How a stage should use it is in
`src/workflows/CLAUDE.md`.

### What each run did (`work_item_runs`)

`markWorkItem` writes the cumulative row and, in the same transaction, a per-run snapshot whenever
it runs inside a workflow run. It takes the run from `LOCALJOBS_WORKFLOW_RUN_ID` and the stage
attempt from `LOCALJOBS_RUN_ID`, which the executor sets for every child, so call sites pass
nothing. The per-run row holds the status, attempts and detail that run recorded, which attempt
wrote it (`run_id`), the cycle, what the item was made `from`, and `changed`: whether the run
changed the item or only re-recorded an identical row (then the detail is not stored again). A
run page is built from these rows, so an old run shows what it recorded and only changed items
are listed. Pass `from: { job, key? }` on a stage that turns one ledger item into another.

### One attempt is counted per run

An item's `attempts` goes up at most once per workflow run (once per cycle, for a
`repeatUntilStable` workflow). The engine retries a failed stage seconds or minutes later, and
each retry tries the stage's failed items again. When every one of those counted, an item used
up its whole budget inside one run: on 20 December 2026, 15 saved places and one hotel were
given up for good within minutes of first failing, and an hour's outage at a provider would have
done the same to every item tried in that hour. The budget is now spent over separate runs,
four nights for a nightly workflow with the usual four attempts.

- `nextItemAttempt(jobName, itemKey)` gives the number to record for an item about to be tried.
  It is the old number when the item has already failed in this run and cycle (it reads the
  per-run row above), and one more otherwise. Use it, not `(getWorkItem(...)?.attempts ?? 0) + 1`.
- `markWorkItem` enforces the same thing as a backstop: a `failed` mark for an item that has
  already failed in this run cannot raise the count, whatever number the caller passes.
- Outside a workflow run (a script, a test with no run id) every failure counts.

### Stored paths are relative

`markWorkItem` runs `detail.markdown` and `detail.path` through `toStoredPath` before saving, so
they are stored relative to the workflows root (`<workflow>/data/out/…`). A job passes its natural
absolute path. This exists because the 2026-07 `src/jobs` to `src/workflows` rename froze every
recorded absolute path and broke "View" for about 500 rows across 13 jobs until
`scripts/backfill-fix-stale-output-paths.ts` repaired them. The output endpoints resolve a
relative path against the current `WORKFLOWS_ROOT`; an absolute one (legacy rows) resolves as
before.

### Lineage

Two nullable columns, `root_key` (the originating input an item descends from) and `parent_key`,
are resolved in `markWorkItem`:

1. An explicit `rootKey` wins.
2. Otherwise inherit the root of the `parentKey` row.
3. Otherwise `root_key = item_key`.

So stages that all key by the same id need no lineage arguments (perfumes keys every stage by
`p.id`). A stage that changes the key or fans out passes `rootKey` (places enrich and llm pass
`rootKey: cid` because they key by `place_id`). A key-changing stage that marks a derived item
with neither `rootKey` nor `parentKey` makes it its own root, and it is silently skipped under a
limit.

### Limited runs: choosing the roots

A manual run can be capped to N originating inputs (`{ limit: N }`). The cap bounds roots, not
per-stage counts: all fan-out of each selected root runs to completion. Scheduled runs are always
unlimited. The root stage is the first member, in topological order, that declares `inputKeys()`;
its keys are the candidate roots, and a workflow is limitable only when some member declares it.
It must be a stage whose ledger tracks per-item completion (for places the resolver, not ingest,
which marks every item done at once).

`selectPendingRoots` freezes the first N pending roots on the run row (`run_limit` and
`selected_roots`). Each child loads them (`getWorkflowRunRoots`) into `ctx.selectedRoots()` and
`ctx.rootAllowed(rootKey)`. On an unlimited run the set is null and `rootAllowed` is always true.

A root is pending unless it is fully processed. `isRootPending` decides, given the job names of
the DAG's terminal wave:

1. Any retryable not-done row anywhere for the root: pending.
2. Otherwise a done row in a terminal stage: fully done.
3. Otherwise a gave-up marker (an `ignored` row, or a `failed` row past its attempts, at any
   stage) with no retryable work: treated as done, so the selector cannot livelock on a root that
   can never progress.
4. Otherwise a stage that declares `settles` says its successful row means nothing further is
   needed: done. (`plex-language-evaluate` settles on `status === 'skip'`, `plex-rename-plan` on
   "already canonical" or "skip", `plex-rename-verify` on "not eligible".) `settles` is read only
   here.
5. Otherwise the root has un-attempted downstream work (the entry stage is done and a later stage
   has no row at all): pending.

Step 5 fixed a real bug: the old rule asked only whether the entry stage was done, so a limited
backlog catch-up selected zero roots and reported success. Step 4 fixed the opposite: a file an
earlier stage judged "nothing to change" never gets a row in the last stage, so it looked pending
for ever and a limited run picked it every time and did nothing.

When a limited run selects no roots from a non-empty candidate set, `runWorkflow` logs a WARN on
the run ("limit N … 0 originating inputs were selectable").

### Snapshot ledgers and pruning

- A stage that re-records a whole snapshot every run uses `snapshotLedger` (batched, reports new /
  changed / unchanged, optional prune). A walk that could not read everything must skip the prune
  and fail (see `src/workflows/CLAUDE.md`).
- When a job's input keys change, old keys leave orphaned rows. A manual prune
  (`POST /api/jobs/:name/prune`, or `orphanedWorkItems` / `pruneOrphanedWorkItems`) removes rows
  whose key is no longer in the job's `inputKeys()` and reports what it removed. Nothing in the
  run or schedule path calls it. The API accepts explicit `{ keys }` for a job with no
  `inputKeys()`, a `{ dryRun: true }` preview, and refuses an empty current set without
  `{ force: true }`, since an empty set would orphan every row.
- `places-ingest` still records its catalogue as one row per CID (`recordIngestLedger`). That is
  harmless and kept, but a first stage no longer has to write rows for the run page: the page
  shows declared outputs.

### Stuck and ignored

An item that failed past `maxAttempts` is stuck: it will not retry, and it surfaces on the
dashboard front page and in alerts (`stuckItems`, `stuckCount`). Two manual controls resolve it,
and they are opposites:

- **Unstick** (`unstickWorkItem`) deletes the failed row, so the item is retried fresh next run.
- **Ignore** (`ignoreWorkItem`) marks the failed row `ignored`: a permanent "give up" for bad
  data. An ignored item is never counted as stuck and never reprocessed, and it surfaces only on
  the overview's Ignored tile (`ignoredItems`).

Both act only on a currently `failed` row and nothing in the run path calls either. There is one
manual-park status, `ignored` (the legacy `dismissed` is migrated to it on startup).

`bulkUnstickItems(scope)` and `bulkIgnoreItems(scope)` do the same for many rows. The scope is
`{ type: 'all' }`, `{ type: 'job', jobName }` or `{ type: 'workflow', jobNames }`.

### Ignoring a surfaced item that did not fail

The audit and recommender workflows use the ledger as a "have I already notified this?" log, and
the owner sometimes wants to silence a finding that is still true (a franchise film they do not
want).

- `ignoreSurfacedItem(jobName, itemKey)` upserts the row to `ignored`, creating it if absent. The
  notify stage then leaves ignored keys out of the report (`ignoredItemKeys(jobName)`) and never
  re-notifies them (`isWorkItemDone` treats `ignored` as done). `ignoreSurfacedItems` is the
  transactional batch.
- `unignoreSurfacedItem(jobName, itemKey)` deletes the `ignored` row. Un-ignore means "forget my
  decision", so the item is treated as brand new and can be notified again in a later digest. That
  is intended.

Ledger names in use: `movie-gaps-notify` (franchise gaps, `MOVIE_GAPS_JOB` with `gapKey(id)`),
`movie-recs` and the TV equivalent (keyed by the recommended title's TMDB id; a `success` row
there is also the never-recommend-again log, and the merge filters on `isWorkItemDone`), and the
missing-seasons notify job (`PLEX_SEASONS_JOB`, keyed `<tmdbId>::S<n>` through
`pairKey(tmdbId, season)`). All of it is manual: nothing auto-ignores. Reuse this shape for any audit workflow that needs the owner to silence a finding.

## Retention

Five daily sweeps run in the daemon (`src/engine/retention.ts`), one after the other. They delete
in chunks (5,000 rows, or 500 saved responses) so no job is blocked for long, and all leave the runs themselves and
`work_items` alone. A chunk that finds the database locked waits and tries again (`withLockRetry`),
so a job or a manual script holding the write lock does not end the sweep for the day.

- **Per-run Inputs & Outputs** (`pruneRunHistoryChunk`). `work_item_runs`, `run_artifacts` and
  `run_inputs` gain rows on every run with no natural bound (a library-wide workflow adds tens of
  thousands a day). They are removed for runs that started more than
  `LOCALJOBS_RUN_HISTORY_KEEP_DAYS` (90) ago, always keeping each workflow's most recent
  `LOCALJOBS_RUN_HISTORY_KEEP_RUNS` (20) runs and anything still running.
- **Log lines** (`pruneOldLogsChunk`). `run_logs` and `workflow_run_logs` lines written more than
  `LOCALJOBS_LOG_KEEP_DAYS` (42, six weeks) ago are removed, always keeping the logs of each
  workflow's most recent `LOCALJOBS_LOG_KEEP_RUNS` (5) runs. `run_logs` grew by about a million
  lines a month and had reached 6.5 million before this existed.
- **Unchanged item rows** (`runsForUnchangedPrune`, `pruneUnchangedItemsChunk`). `work_item_runs`
  rows with `changed = 0` are removed for runs that started more than
  `LOCALJOBS_UNCHANGED_ITEM_KEEP_DAYS` (7) ago, except each workflow's newest 3 runs. The
  library-wide Plex stages re-record every file every run, and no page lists those rows. Items a
  run changed, failed or skipped stay, and so do rows that name an upstream item. Rows from before
  10 November 2026 have no `changed` value, cannot be told apart, and go at 90 days.
- **Service call counts** (`pruneServiceUsageChunk`). `service_usage` rows older than
  `LOCALJOBS_SERVICE_USAGE_KEEP_DAYS` (62). Never less than 32 days is kept, because the monthly
  spend caps are enforced by counting this month's rows.
- **Saved responses** (`expiredServiceCacheRows`, `deleteServiceCacheRows`). `service_cache` rows
  older than `LOCALJOBS_SERVICE_CACHE_KEEP_DAYS` (2, longer than the longest cache lifetime of 22
  hours). A paid service's responses are never removed.

So an old run keeps its status, stages, timings and recorded errors. Its page stops counting the
items it re-recorded unchanged after 7 days. It loses its line-by-line log after six weeks and its
Inputs & Outputs lists after 90 days.

Deleting rows frees pages inside the file for reuse; it does not shrink `data/jobs.db`. To give
the space back to the disk, run `VACUUM` by hand while no workflow is running (it holds the write
lock for a minute or two): `sqlite3 data/jobs.db 'PRAGMA busy_timeout=60000; VACUUM;'`.

## Meters

- `service_usage` is the shared rate and quota meter behind `callService`, coordinated across
  processes. `service_consumers` records which job used which service (unique on the pair, with
  `last_used`). `service_cache` is the per-service response cache.
- `job_usage` (`recordUsage`, `capStatus`) is the simpler per-job meter, for a metered call that
  is not routed through a service. See "Spend caps" in `src/workflows/CLAUDE.md`.
- `scripts/backfill-service-usage.ts` tops up `service_usage` from historical `job_usage` once,
  when a job moves onto a service, so the month's count carries over.

## Resetting a workflow's output

`resetWorkflowOutput` clears `work_items`, `work_item_runs`, `run_logs`, `runs`,
`workflow_run_logs`, `workflow_runs`, `run_artifacts`, `run_inputs`, `notifications` and
`workflow_problems` for one workflow. It uses
subquery deletes (`DELETE … WHERE run_id IN (SELECT id FROM runs WHERE job_name IN (…))`) to stay
under SQLite's 999-variable limit. It keeps the definition tables (`workflows`, `jobs`,
`workflow_jobs`), every user-owned setting and override, and `service_usage` (the meter
behind the spend caps, trimmed only by age: see "Retention"). The file side of the reset is in `src/api/CLAUDE.md`.

The ledger rows are not lost: the reset endpoint reads them with `workflowLedgerRows` and writes
them into the workflow's `data/archive/<timestamp>/ledger.json` before it calls
`resetWorkflowOutput`. `restoreLedgerRows` puts archived rows back with `INSERT OR IGNORE`, so a
row that exists now is never overwritten. Run history and logs are not archived.

## Manual scripts that change the database

All are run by hand from the main checkout, never scheduled, and safe to re-run. The Plex repair
and undo scripts are documented in their own workflows' `CLAUDE.md`.

| Script | What it does |
|---|---|
| `scripts/backfill-service-usage.ts` | Tops up `service_usage` from historical `job_usage` when a job moves onto a service |
| `scripts/backfill-fix-stale-output-paths.ts` | The one-time repair of absolute output paths frozen by the 2026-07 folder rename |
| `scripts/cleanup-legacy-display-rows.ts` | Deletes the whole ledger of each listed job whose rows existed only to be displayed and whose stage now declares its output. Dry-run by default, `--apply` to delete. Add a job to its list when you remove such a ledger |
| `scripts/cleanup-listens-spotify.ts` | Removed the rows of the retired `listens-*` workflows and an old `spotify` service. It now refuses to run, because `spotify` is a live service again |
| `scripts/cleanup-stocks.ts` | Removes the rows of the retired `stocks-sync` and `stock-digest` workflows, their jobs and their four services. Dry-run by default, `--apply` to delete |
| `scripts/restore-workflow-archive.ts` | Puts back the files and ledger rows that "Clear output data" archived, adding only what is missing now. Dry-run by default, `--apply` to restore |

## User-owned columns on `workflows`

`enabled`, plus the overridable properties, each with an `_overridden` flag and an
`_overridden_at` timestamp: `schedule`, `max_concurrency`, `notify_enabled`. `syncWorkflow`'s
upsert (`upsertWorkflowStmt`) keeps an overridden value and refreshes the rest from the manifest, for example
`schedule = CASE WHEN schedule_overridden = 1 THEN schedule ELSE excluded.schedule END`.
`certified` is a plain flag with no override column, and the upsert never mentions it. `category`
and `description` always refresh from the manifest. Services have the same arrangement for their
limits (`limits_overridden`, `limits_overridden_at`) and jobs for `timeout_ms`. The endpoints and
the rules for each are in `src/api/CLAUDE.md`.

The `jobs` table has no `schedule` or `enabled` column (dropped by `migrateDropJobColumns`): those
belong to the workflow.
