# CLAUDE.md: src/api/

`server.ts` is the daemon's HTTP API on `127.0.0.1:4789`, built on Node `http` with no framework.
The dashboard is its only regular client and is documented in `dashboard/CLAUDE.md`.

## Routing

Routes are a declarative table, `routes: Route[]` of `{ method, pattern, handler }`, matched by
`matchRoute`. A `:name` segment in a pattern matches any one path segment and is captured into
`ctx.params`; every other segment must match literally; and the pattern and the path must have the
same number of segments. That last rule matters: the old chain of
`if (parts[3] === 'runs')` checks matched any path with `runs` in that position, so
`GET /api/workflows/foo/runs/extra` hit the `:name/runs` handler when it should have been a 404.

To add an endpoint, append an entry to `routes`. Order does not matter.

## Reads and writes

`GET` endpoints only read. Every mutating endpoint is a `POST` behind one loopback / token guard.
A new mutating endpoint goes behind the same guard and validates its body before it reaches the
store, answering 400 on bad input.

There is no `POST /api/jobs/:name/run` or `/toggle`. You run and enable a workflow, never a job.

## Running, cancelling, resuming

| Endpoint | Notes |
|---|---|
| `POST /api/workflows/:name/run` | Body `{ limit: N }` caps a manual run to N originating inputs (only for a limitable workflow; the payload exposes `limitable`). Answers **409** with `{ error, running: true }` when `workflowRunInProgress(name)` is true, so the caller knows it did not start |
| `POST /api/workflow-runs/:id/cancel` | Aborts the run; the in-flight child is hard-killed |
| `POST /api/workflow-runs/:id/resume` | Starts a new run that reuses the earlier run's committed stages. Not offered for a `repeatUntilStable` workflow |
| `POST /api/workflows/:name/toggle` | The enable switch |

## Workflow settings the owner can edit

Three properties share one mechanism. The manifest value seeds the column on sync. A dashboard
edit stores the new value and sets an `_overridden` flag plus an `_overridden_at` timestamp. From
then on `syncWorkflow` keeps the override and no longer refreshes that column from code. The
engine or scheduler reads the effective value (override, else the synced manifest value, else the
default) fresh, so an edit takes effect without a daemon restart.

| Property | Endpoint and body | Validation | Takes effect | Payload field |
|---|---|---|---|---|
| Schedule | `POST /api/workflows/:name/schedule { schedule }` (`updateWorkflowSchedule`) | Parsed with `new Cron(expr, { paused: true })`; invalid is 400. A workflow that declares `expectedMinutes` must also stay inside the quiet hours, else 400 (`src/core/CLAUDE.md`). Blank clears it to `null`, which means manual only | At once: `rescheduleWorkflow(name, schedule)` re-registers the live cron | `schedule` |
| Max concurrency | `POST /api/workflows/:name/concurrency { maxConcurrency }` (`updateWorkflowConcurrency`) | A positive integer, or `0` for unlimited; anything else is 400 | Next run | `effective_max_concurrency` (`0` signals unlimited, since `Infinity` cannot be serialised) |
| Notifications | `POST /api/workflows/:name/notify { notifyEnabled }` (`updateWorkflowNotifyEnabled`) | A boolean, else 400. On or off only: there is no "only on failure" mode | Next run | `effective_notify_enabled` |

Related, with different rules:

- **`certified`** is a plain owner-set flag with no code default and no override column:
  `POST /api/workflows/:name/certify { certified }` (`setWorkflowCertified`) does a bare `UPDATE`.
  `syncWorkflow` never mentions the column, so a code sync cannot reset it. It marks a workflow
  "reviewed and settled" and has no functional effect, except that the admin page's bulk reset
  skips certified workflows unless forced. It is exposed on both workflow payloads, which spread
  the raw row.
- **`category`** is owned by the manifest, like `description`: refreshed on every sync, with no
  override column and no endpoint. Values in use: `second-brain` (places, perfumes, plex-profiles,
  media-reviews, vault-sync), `recommendations` (movie-recommendations, tv-recommendations,
  missing-tv-seasons, missing-movies), `regular-maintenance` (everything else). A manifest with
  none is `uncategorized`.
- **A job's timeout** can be overridden the same way through `POST /api/jobs/:name/timeout`.
- **A service's limits** likewise through `POST /api/services/:name/limits` (see
  `src/services/CLAUDE.md`).

### An override is provisional

An `_overridden` flag lets a dashboard edit take ownership away from the code default for a
while. It is not the value's permanent home. Once an override has been stable for two weeks or
more, fold it into the manifest or service definition and clear the flag by hand (there is no
"reset to code default" action). The weekly `overrides-audit` workflow reports overrides that are
two or more weeks old or of unknown age. It only reports.

Every new column for one of these goes in `schema.sql` and in an additive migration, with no index
(see `src/db/CLAUDE.md`).

## Clearing a workflow's output

`POST /api/workflows/:name/reset-output` clears a workflow's output so the next run starts from
scratch. It answers 409 while a run is active.

- Archived, not deleted: the ledger rows and the contents of the workflow's `data/out/**`. They
  are moved to `data/archive/<timestamp>/` first (see below). The `data/out` directory itself
  stays, empty.
- Deleted for good: all member and workflow run history and logs, and the per-run artifact and
  input records (`resetWorkflowOutput`).
- Kept: `data/raw/**`, `data/chrome-profile/`, `data/archive/**`, any other folder under `data/`
  (the places workflow's `data/keep`), `.env`, the definition tables, every user-owned setting and
  override, and the `service_usage` spend meter.

### The archive

A reset used to delete the files and the ledger. In August 2026 that sent about 660 saved places
through Gemini a second time, because to the next runs every place looked new. So now nothing a
reset removes from `data/out` or the ledger is lost:

```
<workflow>/data/archive/<timestamp>/out/**          everything that was in data/out, moved
<workflow>/data/archive/<timestamp>/ledger.json     the work_items rows the reset deleted
<workflow>/data/archive/<timestamp>/manifest.json   which workflow, when, how many rows, which files
```

`archiveWorkflowOutput` does it, and it runs BEFORE `resetWorkflowOutput`: if the archive cannot
be written, the endpoint answers 500 and nothing is deleted. The response carries `archivedTo`
(null when there was nothing to archive, in which case no folder is made). Nothing in the
framework reads `data/archive`, so to the workflow the output is gone. Nothing deletes an archive
either: clearing old ones is the owner's job, by hand.

`scripts/restore-workflow-archive.ts <archive folder>` puts one back (dry run by default,
`--apply` to act). It only adds: a file or a ledger row that exists now is left alone, so
whatever a run produced since the reset wins. It does not bring back run history.

`findWorkflowDataDir` finds the workflow's `data` folder by scanning `WORKFLOWS_ROOT` for
`*.workflow.ts` and importing each to match on `default.name` (already in the module cache after
startup); `findWorkflowDataOut` is the same with `/out`, and only when that exists.
`archiveWorkflowOutput` has two path guards: the folder must be inside `WORKFLOWS_ROOT`, and it
must be named `data`. `deleteDataOutContents` is no longer called by a reset; its guards are the
same idea (inside `WORKFLOWS_ROOT`, and a path containing `/data/out/`).

`POST /api/workflows/reset-output-all` does the same for every workflow. It skips certified ones
unless the body is `{ force: true }`. Force never resets a workflow with an active run. A workflow
whose archive cannot be written is skipped, with the reason, and nothing of it is cleared.
`POST /api/cache/clear` empties the per-service response cache and is unrelated to output.

## Serving output files

| Endpoint | Serves |
|---|---|
| `GET /api/workflows/:name/output-items` | For the workflow page. `artifacts`: the latest artifact each output of the product stage committed in any run (`latestProductArtifacts` in `src/engine/reporting.ts`; the product stage is the one marked `product: true`, else the final stage). `items`: the `success` rows, newest first, of every ledger that stage's attempts write to (`ledgersWrittenByJob`, then `workflowTerminalItems`). Always paged: `limit` (default 100, max 500), `offset`, `total` |
| `GET /api/workflows/:name/output?job=&key=` | One item's file, for the workflow page's "View" |
| `GET /api/workflow-runs/:id/output` | The same for an item of one run |
| `GET /api/output-file` | A file by recorded path, for run-page previews |
| `GET /api/workflow-runs/:id/stage-io` | A run's Inputs & Outputs (`stageIo`). Paged: `limit` (default 100, max 500), `inputsOffset`, `outputsOffset`, per-side totals |
| `GET /api/workflow-runs/:id/artifact-items` | The items of one artifact (`artifactItems`) |

Every file read is confined to a workflow's own `data/out/` tree: resolve, realpath, a prefix
check and a `/data/out/` check, no traversal. So output files must live under `data/out/`. A
stored path that is relative resolves against the current `WORKFLOWS_ROOT`; an absolute one
(legacy rows) resolves as it always did.

### Output forms

An item declares how it should be rendered with `detail.format`, which defaults to `markdown`.

- `markdown`: the path is `detail.markdown`, served through `safeOutputMarkdown` (must end in
  `.md`). Existing rows with no `format` use this.
- Anything else (`json`, `text`, `size-table`, `library-snapshot`, …): the path is `detail.path`,
  served through `safeOutputFile` (any extension, same guards). The response includes `format` so
  the dashboard can pick a viewer.

To add a form, a stage records `{ name, format: '<key>', path }` in the item's detail. The API
serves it with no change here. The dashboard then needs a renderer for `<key>`
(`dashboard/CLAUDE.md`, "Rendering an output file"). Payloads are capped at 512 KB except where
`outputPayloadMax(format)` says otherwise (`library-snapshot`).

## Gates

- `GET /api/workflow-runs/:id` returns `gates[]`, each with its state (`gateStatesForRun`:
  `passed`, `failed` or `pending`, from the verdicts in `run_inputs`) and the artifact's
  description.
- `GET /api/workflow-runs/:id/gates/:producer/:key` is one gate in one run: what the engine
  recorded, never re-checked against today's files.
- `GET /api/workflows/:name/gates/:producer/:key` is the gate with no run: key, description,
  producer, consumer, declared shape. It reads no files.

## Stuck, ignored, pruned

The store functions and their meaning are in `src/db/CLAUDE.md`. All of these are manual; nothing
in the run path calls them.

| Endpoint | Effect |
|---|---|
| `POST /api/stuck/unstick`, `/api/stuck/ignore` | One failed item: delete the row to retry it, or mark it `ignored` |
| `POST /api/stuck/unstick-bulk`, `/api/stuck/ignore-bulk` | Body `{}` or `{ scope: 'all' }`, `{ scope: 'job', job }`, or `{ scope: 'workflow', workflow }` (resolved to member jobs through `getWorkflowJobs`; an unknown name is 400). Returns `{ ok, unstuck }` or `{ ok, ignored }` |
| `GET /api/stuck`, `GET /api/ignored` | The lists behind the overview tiles |
| `POST /api/movie-gaps/:tmdbId/ignore` and `/unignore` | A franchise gap (`missing-movies`) |
| `POST /api/movie-recs/:tmdbId/ignore` and `/unignore` | A film recommendation |
| `POST /api/tv-recs/:tmdbId/ignore` and `/unignore` | A TV recommendation |
| `POST /api/missing-seasons/:tmdbId/:season/ignore` and `/unignore` | A missing season |
| `POST /api/movie-gaps/ignore-bulk { tmdbIds }`, `POST /api/missing-seasons/ignore-bulk { items: { tmdbId, season }[] }` | The group-level "Ignore all". Ignores exactly those keys; it is not a standing rule on the collection or show |
| `POST /api/jobs/:name/prune` | Removes ledger rows whose key is no longer in the job's `inputKeys()`. Accepts `{ keys }`, `{ dryRun: true }`, and needs `{ force: true }` for an empty current set |

An unignore returns `{ ok: true, unignored: <rows> }`.

## Services

- `POST /api/services/:name/limits` edits `ratePerMinute`, `dailyCap` and `monthlyCap`
  (`updateServiceLimits`).
- `GET /api/services/:name/consumers` returns the jobs that have called the service, grouped by
  workflow (joined through `workflow_jobs`).
