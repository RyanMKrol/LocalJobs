# CLAUDE.md: working in this repo

Guidance for Claude when asked to change or extend this project.

**This file is an index plus the rules that apply everywhere. Keep it under about 40,000
characters.** It is loaded into every session, so every line here costs context on every task.
Detail about one area lives in the `CLAUDE.md` next to that code, which Claude Code loads when
you work in that folder. When you learn something new, put it in the area file and add at most
one line here. Do not paste area detail back in.

## ⛔ Every session: read first, before any work

At the start of every session in this repo, before planning, answering or editing anything, read
in full:

1. **This file.** Architecture, conventions, how to add jobs.
2. **`README.md`.** What the app does and how it runs.

Then read the doc that sits next to the code you are about to touch ("Where to look for what"
below maps tasks to docs). Do not rely on a tool loading it for you: if you are about to change
the database, read `src/db/CLAUDE.md` first.

These docs are the source of truth between sessions and are kept up to date on purpose. If you
find them contradicting the code, the code wins: fix the docs to match and tell the user. Do not
assume you remember this project from a previous session.

## ✅ Documentation is part of every change (Definition of Done)

**A change is not done until the docs are updated in the same change.** Stale docs are a bug.
Update as you go, in the same commit as the code:

- **Jobs** (added, removed, renamed, schedule or behaviour changed): the workflow's own
  `CLAUDE.md`, the workflow table here, and the list in `README.md`.
- **Architecture or data flow** (new module, new table or column, changed interaction): the area
  doc, plus the Architecture section and file map here if the top-level picture changed.
- **Commands, ports or services** (new npm script, port, launchd agent, install or restart step):
  this file and `README.md`.
- **Conventions**: a rule for one area goes in that area's `CLAUDE.md`; a rule that applies
  everywhere goes in Conventions here, as one line.
- **Config** (new env var): `.env.example` and the doc that describes the feature.

Before declaring a task complete, ask: do this file, the area doc and `README.md` still describe
what the code does? Did I add or rename anything that belongs in the file map, the ports table or
the workflow list?

## 🔐 Secrets & git hygiene (non-negotiable)

This repo is **public**. Two hard rules:

1. **Never commit credentials.** No API keys, AWS/GCP secrets, tokens, passwords or private
   endpoints in any tracked file: not in code, not in docs, not in `.env.example` (placeholders
   only). Secrets live in `.env`, which is gitignored and read through `process.env`.
2. **Never commit private jobs.** The framework is public; the owner's own jobs are not.
   Top-level `src/workflows/*.job.ts` files are gitignored. A new private workflow lives in its
   own subfolder added to `.gitignore`. Never force-add a private file.

Before any commit, run `git status` and confirm no `.env`, no private `*.job.ts` and no
credentials are staged. Stage files by name. If you spot a secret about to be committed, stop and
tell the user.

## 🚫 Broker / trading APIs are READ-ONLY, always (non-negotiable)

Any job or service that talks to a stock or investment broker API must be strictly read-only. (No
workflow does today: the two Trading212 ones were retired in December 2026. The rule stands for
any that is added.) This repo must never issue a mutating request to a broker:
no placing, cancelling or modifying an order, no transfers, no account changes. Only `GET` / read
endpoints. This is a hard constraint like the secrets rule, not a default to relax for
convenience. If a task would need a mutating call, it is out of scope for this repo: stop and
flag it.

## ⚠️ Commit + push as you go (non-negotiable)

Make small commits as each coherent change lands, one per layer or feature, and push each one
immediately. Do not batch work up, do not defer a commit while you move on to the next request,
and do not wait to be asked.

Why it is a hard rule here: the build harness (`.harness/scripts/loop.sh`) has `LOOP_AUTORESET=1`
(set in `.harness/config/harness.env`).
If the working tree is dirty when a run starts, the loop stashes everything and hard-resets to
`origin/main`. Uncommitted work is not lost (`git stash list` recovers it), but the loop then
builds against stale state until someone notices. A full backlog sweep once sat uncommitted for a
whole session. Treat "uncommitted" as "not durable".

## Pull requests do not wait for the owner's review

The owner's rule (21 December 2026): when Claude opens a pull request here, it has tested the change
itself, so it merges the pull request itself. Do not ask for a review or wait for one.

- Merge only when the checks under "Conventions" have passed, CI is green on the latest commit, and
  there is no conflict or unanswered review comment.
- This is about merging. It does not change what else needs the owner's go-ahead, or "Always restart
  what you changed" below. Say in the final message whether the change is live on the Mini yet.
- The build loop is separate: a task it runs still never merges or pushes (see the end of this file).

## Where to look for what

The model:

- A **workflow** is a manifest (`*.workflow.ts`): a schedule and a graph of **stages**. Only
  workflows are scheduled and run; a stage never runs on its own.
- A **stage** is built with `defineStage`. It declares named **inputs** and **outputs**. An input
  is fed by a stage it depends on that outputs the same artifact. The engine hands a stage what
  was written for it in the same run, records what it writes, and fails it if it writes nothing.
  That hand-over is the **gate**. There is nothing else to wire.
- A stage that works through many items keeps a **ledger** (`work_items`): one row per item, so a
  re-run skips what is done. The ledger is for idempotency. It is not how data moves between
  stages and it is never written just to show something on the dashboard.
- The **daemon** schedules workflows and runs each stage in its own child process. The
  **dashboard** only reads. A run page is drawn from what the engine recorded for that run.

| If you are… | Read |
|---|---|
| adding a workflow or a stage | "How to add a job" and "Ports" here, `src/workflows/CLAUDE.md`, and one existing workflow of the same shape: `mount-keeper/` (one stage), `places/` (a chain), `tv-recs/` (fan-out and fan-in), `perfumes/` (items, built on `eachItem`) |
| changing an existing workflow | its own `CLAUDE.md` first: the stage table and the invariants worth protecting |
| changing the engine | `src/engine/CLAUDE.md` and `src/engine/README.md`, then add or extend a scenario in `src/engine/scenarios/` |
| working out why a run did what it did | the run page (framework log, timeline, each stage's Inputs & Outputs, the padlocks), then "Run lifecycle" in `src/engine/CLAUDE.md` |
| proving a failure path on a real run | fault injection: `src/engine/README.md` |
| calling a paid or rate-limited API | `src/services/CLAUDE.md` |
| touching the database or the ledger | `src/db/CLAUDE.md` |
| adding or changing an API endpoint, or a setting the dashboard edits | `src/api/CLAUDE.md` |
| changing the dashboard | `dashboard/CLAUDE.md` |
| using the Plex client, the browser helper, the notifier or the scheduler | `src/core/CLAUDE.md` |
| editing the backlog or anything under `.harness/` | `.harness/CLAUDE.md` (which imports `.harness/custom/CLAUDE.md`) |
| deploying a change | "Always restart what you changed" below |

Three things that catch people out:

- **A child process runs the code on disk.** A half-edited file under `src/` is live for the next
  stage that starts (one starts every hour). Do multi-file work in a git worktree and move `main`
  only at a green commit.
- **A script run from a worktree opens that worktree's own, empty database.** Anything meant to
  look at or change the live `data/jobs.db` must be run from the main checkout.
- **Any run of `plex-language-fix` walks the whole Plex library** (about 105 minutes), and the
  daemon cannot be restarted while it does. Its schedule is held inside the quiet hours for that
  reason. Do not start one by hand casually.

Open as of 2026-12-20 (delete a line when it is dealt with):

- `plex-poster-backup` ended `partial` on 20 December: `plex-posters-record` timed out three
  times while listing the archive folder, and directory listings on both NAS shares were slow
  that day. No snapshot was written that week. The cause is not known. Both NAS stages now log
  each archive step with its time, so the next slow run names the step.
- Most item-loop stages still write their loop by hand; only perfumes uses `eachItem`.

## What this project is

`local-jobs` is a self-hosted job orchestrator and dashboard that runs on an always-on **Mac
Mini**. It hosts long-running or headless local work that does not fit serverless or a web
request.

Keep it **simple, local and dependency-light**. This is a personal tool, not a distributed
system. Do not introduce Docker, external databases, message queues or cloud infra unless asked.

### Shipped example workflows

The repo ships 27 worked-example workflows under `src/workflows/`. Each one's full documentation
(stages, file paths, ledger conventions, credentials, schedule, invariants) lives in its own
`CLAUDE.md` in its folder. This table is an index: one line each, and no more.

| Workflow | Folder | What it does |
|---|---|---|
| places | `places/` | Google Saved Places: CSVs, resolve CIDs, Google Places API, Gemini summaries, markdown profiles |
| perfumes | `perfumes/` | Fragrantica profiles: find URL, headless-Chrome fetch, parse, Claude CLI write-up |
| missing-tv-seasons | `missing-tv-seasons/` | Weekly digest of complete seasons missing from Plex that TMDB says are out at home |
| missing-movies | `missing-movies/` | Weekly digest of films out at home that are missing from collections you partly own |
| movie-recommendations | `movies/` | Monthly film recommender: snapshot, 8 Claude branches, merge, verify, digest |
| tv-recommendations | `tv-recs/` | The same for TV shows |
| workouts-sync | `workouts-sync/` | Monthly Hevy workout sync and a Claude-narrated 6-month progress report |
| projects-sync | `projects-sync/` | Weekly GitHub repo catalogue with a Claude-summarised profile per project |
| claude-warmer | `claude-warmer/` | Warms the Claude usage window at 06:00 and 16:00, and sends a push when the Claude CLI is logged out or cannot use the subscription |
| vercel-daily-redeploy | `vercel-daily-redeploy/` | Production deploys of the owner's `ryankrol.co.uk` and `PomoDiary` checkouts, every third day |
| plex-space-saver | `plex-space-saver/` | Weekly report of where Plex disk space is going |
| plex-library-guard | `plex-library-guard/` | Daily per-file snapshot diff; one urgent push if the library shrinks or a file disappears |
| plex-language-fix | `plex-language-fix/` | Daily at 02:00: finds each title's original language and applies audio and subtitle defaults through Plex's API, once per file, with an undo log; a push names new files without their original language |
| plex-profiles | `plex-profiles/` | Weekly markdown profile per Plex title, from the Plex API, no LLM |
| overrides-audit | `overrides-audit/` | Weekly report of dashboard overrides that are two or more weeks old |
| plex-rename | `plex-rename/` | Daily canonical renamer; report-only until `PLEX_RENAME_APPLY_ENABLED=1` |
| plex-episode-check | `plex-episode-check/` | Weekly: switches a show to the TMDB episode order its files follow, then finds seasons whose files are not the episodes Plex says they are; renaming those is report-only until `PLEX_EPISODE_CORRECT_ENABLED=1` |
| plex-poster-backup | `plex-posters/` | Weekly poster archive on a NAS share, with an alert when a poster changed |
| plex-poster-lock | `plex-poster-lock/` | Weekly lock of every poster not yet locked |
| plex-collection-check | `plex-collection-check/` | Weekly: tells the owner, once each, about films that belong in one of their Plex collections and are not in it (read-only) |
| mount-keeper | `mount-keeper/` | Hourly guard that keeps the NAS SMB shares mounted (no pushes) |
| media-reviews | `media-reviews/` | Daily pull of the owner's reviews from the website's DynamoDB tables (read-only) |
| vault-sync | `vault-sync/` | Daily copy of five workflows' markdown output into the second-brain vault; never deletes; writes `.sync-status.json` (per-source freshness) every run, and ends `partial` when a source newly failed |
| spotify-plays | `spotify-plays/` | Hourly: adds the last 50 Spotify plays to a play log in the database, the only copy of that history |
| spotify-watch | `spotify-watch/` | Hourly: sends a push when `spotify-plays` has failed or not run for about three hours |
| artist-genres | `artist-genres/` | Weekly: an Anki card (artist, three genres) for each new artist with an album played start to finish five times |
| padel-alerts | `padel-alerts/` | Every five minutes: emails once per event when a watched padel session has a free place on sale |

## Architecture (how it fits together)

```
launchd ──keeps alive──▶ daemon (src/daemon.ts)
                            │  scheduler (croner) ──schedules──▶ workflow-executor
                            │  HTTP API on :4789                  (orchestrates member
                            │  (manual run ─┐                      jobs in DAG order)
                            │   ─▶ executor)│                            │
                            │               └────────┬───────────────────┘
                            │                        ▼
                            │                     executor ──spawns──▶ child (src/runJob.ts)
                            │                  (single job,              runs ONE job,
                            ▼                   timeout/retries)          emits NDJSON
                         SQLite (data/jobs.db, WAL)  ◀── daemon writes run state; children write the ledger
                            ▲
                         dashboard (Next.js, :4788) ── polls the API, read-only
```

- **The daemon is the only long-lived process.** launchd keeps one daemon alive and the daemon
  schedules every workflow. Never create one launchd agent per job.
- **Each stage runs in its own child process,** so a hang or crash cannot take the daemon down
  and a timeout can hard-kill it.
- **Every job belongs to exactly one workflow.** There are no standalone jobs: a lone job is a
  one-stage workflow with its own manifest. The workflow owns the schedule and the enable toggle.
- **Who writes what.** The daemon is the sole writer of run state (runs, logs, progress). A child
  reports those as NDJSON on stdout, and writes its own work directly: the ledger and the service
  meters. Every process opens the same SQLite file in WAL mode.
- **A child runs the code on disk; the daemon runs the code it started with.** A half-edited file
  is live for the next child. A schema migration first runs in whichever process opens the
  database next, so migrations must be additive and safe to race.
- **The dashboard and the product API's `GET` side only read.** The dashboard never touches
  SQLite and is not needed for jobs to run. Backlog state for the build harness is written by a
  separate dashboard under `.harness/` (port 4791), not by this product.

How a run behaves, in one line each. The detail for all of these is in `src/engine/CLAUDE.md`:

- Independent stages run in parallel, up to the workflow's `maxConcurrency` (default 4).
- A stage starts only when every stage it depends on succeeded and each of its inputs resolves to
  what was committed in this run. An input that does not resolve fails the stage without
  starting it (a gate failure).
- One active run per workflow. A second start is refused (the API answers 409).
- Failed attempts are retried with a backoff. A running workflow can be cancelled, which
  hard-kills the child.
- A failed run can be resumed: a new run that reuses stages whose outputs are unchanged.
- A workflow can wait for others to finish before it starts (`after` on the manifest).
- `repeatUntilStable` re-runs the DAG until nothing retryable is left, and stops early when a
  cycle makes no progress.
- Every stage of every run gets a recorded outcome and reason, including stages never reached.
- A run sends at most one push, and only when it has something to say: news a stage announced with
  `ctx.announce`, or what broke in a `partial` or `failed` run. The same problem is pushed again
  only once a week. A run that worked and has no news is silent. (`src/core/CLAUDE.md`)
- A stage that had work and completed none, or an item that failed inside a stage that said it
  succeeded, makes the run `partial`.

## Ports: how stages hand data to each other

A stage declares named **inputs** and **outputs**. The engine binds them, passes inputs in,
records outputs, and derives gates and the run page's Inputs & Outputs from that record.

```ts
// contracts.ts: what the data IS, how to check it, how to show it
export const tvSnapshot = jsonArtifact<TvSnapshotFile>({
  key: 'tv-snapshot',
  description: 'The Plex TV library snapshot.',
  check: (v) => fromChecks([{ label: 'has shows', ok: Array.isArray(v?.shows), actual: `${v?.shows?.length} show(s)` }]),
  summary: (v) => `${v.shows.length} show(s)`,
  items: (v) => v.shows.map((s) => ({ id: String(s.tmdbId), title: s.title })),
});

// stages/merge.job.ts
export default defineStage({
  name: 'tv-rec-merge',
  inputs: {
    snapshot: { artifact: tvSnapshot },                    // one producer
    branches: { artifact: tvBranchSuggestions, many: true }, // fan-in: every producer
  },
  outputs: { recommendations: { artifact: tvRecommendations, location: () => cfg.recsOut } },
  async run(ctx) {
    const snapshot = ctx.input('snapshot').read();
    const files = ctx.inputs('branches').map((b) => b.path);
    ctx.output('recommendations').write(merge(snapshot, files));
  },
});
```

The rules, all checked when the registry loads (a violation stops the daemon):

- **An input binds to a direct dependency that outputs the same artifact key.** Exactly one for a
  plain input, every one for a `many` (fan-in) input. `from` is only for picking between several.
  To read something from further back, add the edge to the manifest, so the DAG on the dashboard
  is the real data flow.
- **Every edge carries data.** A `dependsOn` entry that feeds none of the stage's inputs is an
  error.
- **Every workflow is on ports.** The registry refuses a workflow whose stages do not declare
  inputs and outputs.

What the engine guarantees at run time:

- **Inputs come from this run.** Each input is resolved to the artifact its producer committed in
  this workflow run and cycle, from its final successful attempt. A file left over from an
  earlier run is never accepted, and something else rewriting the file between two stages fails
  the gate.
- **"Succeeded" means "its outputs are committed".** `ctx.output(p).write(value)` checks the value
  first and writes nothing if it fails. A declared output that was not written fails the stage.
- **Carrying forward is explicit.** An output marked `cumulative: true` is a store the stage adds
  to over many runs. Any other output deliberately left alone needs
  `ctx.output(p).unchanged(reason)`.
- **A fan-in waits for everyone and gets everyone.** `ctx.inputs(port)` returns one handle per
  producer, in manifest order.

Storage kinds: `jsonArtifact` (one JSON file), `fileArtifact` (any other file), `dirArtifact` (a
directory of per-item files; give it `files: (name) => boolean` when the directory also holds
files that are not part of the artifact), `ledgerArtifact` (the data travels in the `work_items`
ledger), `inlineArtifact` (a small value kept in the run record, for a stage whose only product
is a count or a verdict).

`ctx.run` gives the stage its identity (`runId`, `workflowRunId`, `workflowName`, `attempt`,
`cycle`, `trigger`). `ctx.input(p).used(items)` reports which items of an input the stage
actually used. Test a ports stage with `makeTestContext(def, { inputs })` from
`src/engine/testing/context.ts`.

## File map

One line per path. The area docs describe each in detail.

| Path | Responsibility |
|---|---|
| `src/config.ts` | Env-driven config (ports, bind host, CORS, auth token, db path, ntfy, Chrome profile dir, retention, quiet hours) and the test guards `resolveDbPath` / `resolveWorkflowDataDir` |
| `src/daemon.ts` | Long-lived entrypoint: sync jobs and workflows, reap orphans, start scheduler, API and the retention sweep |
| `src/runJob.ts` | Child entrypoint: run one job, emit NDJSON |
| `src/engine/` | Everything that runs a workflow. Public surface: `index.ts`. See `src/engine/CLAUDE.md` |
| `src/engine/ports.ts`, `stage-runtime.ts`, `resolve-inputs.ts` | The stage contract and artifact constructors; the child side (context, commits, end-of-run sweep); the daemon side (resolving inputs) |
| `src/engine/workflow-executor.ts`, `executor.ts`, `dag.ts` | Orchestrating a workflow run; spawning one child with timeout, retries and cancel; the DAG and gate classification |
| `src/engine/child-main.ts`, `host.ts`, `protocol.ts`, `types.ts` | The body of the child; how the application plugs in; the child-protocol version; the engine's types |
| `src/engine/items.ts`, `checkpoint.ts`, `fsjson.ts`, `hash.ts` | `eachItem` and `snapshotLedger`; save-then-mark; atomic JSON and file helpers; file and directory fingerprints |
| `src/engine/resume.ts`, `reporting.ts`, `retention.ts`, `faults.ts` | Resume planning; a run's Inputs & Outputs for the dashboard; the daily trims of old run detail, log lines, service call counts and saved responses; fault injection |
| `src/engine/scenarios/`, `src/engine/testing/` | Fixture workflows run end to end, and the test harness |
| `src/core/` | What workflows share: `plex-client.ts`, `plex-posters.ts`, `browser.ts`, `services.ts` (`callService`), `run-notifications.ts`, `notifier.ts`, `scheduler.ts`, `quiet-hours.ts`, `log-timestamps.ts`, `recommender/`, `home-release.ts`, `dates.ts`, `types.ts`. See `src/core/CLAUDE.md` |
| `src/db/schema.sql`, `src/db/index.ts` | The fresh-database schema; the connection and migrations |
| `src/db/store.ts`, `src/db/store/` | A barrel, and every query split by domain. See `src/db/CLAUDE.md` |
| `src/api/server.ts` | The HTTP API: a `routes` table matched by `matchRoute`. See `src/api/CLAUDE.md` |
| `src/services/*.service.ts`, `lib.ts`, `claude.ts` | Daemon-wide service definitions, `defineService` and the spend-cap math, the Claude CLI helper. See `src/services/CLAUDE.md` |
| `src/workflows/registry.ts` | Discovers `*.job.ts`, `*.workflow.ts` and `*.service.ts`, installs the engine host, and refuses to load on any broken definition |
| `src/workflows/<workflow>/` | One folder per workflow: manifest, `contracts.ts`, `config.ts`, helpers and `data/` at the root, per-stage code in `stages/`, and its own `CLAUDE.md` |
| `dashboard/app/` | Next.js dashboard: pages, `components/`, `ui.tsx`, `lib/api.ts`, `globals.css`. See `dashboard/CLAUDE.md` |
| `dashboard/scripts/` | `_dashboard-harness.mjs` (shared pages and fixtures), `mobile-check.mjs`, `visual-check.mjs` |
| `scripts/` | launchd installers, `start-daemon.sh`, `safe-restart.sh` (the only sanctioned daemon restart), `run-tests.ts`, and manual one-off admin and repair scripts (dry-run by default, `--apply` to act; each is documented in the workflow it serves) |
| `.harness/` | The autonomous build harness: scripts, backlog, worklog, its own dashboard |

## How to add a job (the common request)

Every job belongs to a workflow. A lone job is a one-stage workflow with its own manifest.

1. Create `src/workflows/<name>/stages/<stage>.job.ts` with `defineStage`. Every stage declares
   what it writes (and, if it follows another stage, what it reads):
   ```ts
   import { defineStage, fromChecks, jsonArtifact } from '../../../engine/index.js';

   // Usually in the workflow's contracts.ts.
   const report = jsonArtifact<{ items: string[] }>({
     key: 'my-report',
     description: 'One plain sentence saying what this is.',
     check: (v) => fromChecks([{ label: 'has items', ok: Array.isArray(v?.items), actual: `${v?.items?.length} item(s)` }]),
     summary: (v) => `${v.items.length} item(s)`,
   });

   export default defineStage({
     name: 'my-thing-build',        // stable (it is the DB primary key), unique across all jobs
     description: 'A real paragraph: what the stage does step by step, what it reads and ' +
       'writes, anything notable. Plain prose, no markdown. It shows on the job page and ' +
       'on every run.',
     timeoutMs: 600_000,            // 0 = no timeout
     maxRetries: 3,
     outputs: { report: { artifact: report, location: () => config.reportOut } },
     async run(ctx) {
       ctx.log('message');          // run_logs, shown live in the dashboard
       ctx.progress(50, 'halfway'); // progress bar 0..100
       ctx.output('report').write({ items: [] }); // checked, written atomically, recorded
       // throw to fail the run
     },
   });
   ```
   Pick the output that fits (see "Ports"). A stage that works through a list uses `eachItem`.
2. Declare it in a manifest. The workflow carries the schedule:
   ```ts
   // src/workflows/<name>/<name>.workflow.ts
   import type { WorkflowDefinition } from '../../core/types.js';

   const workflow: WorkflowDefinition = {
     name: 'my-thing',              // must differ from every job name, its own stage's included
     description: 'what it does',
     schedule: '0 3 * * *',         // croner cron, or null for manual-only
     jobs: [{ job: 'my-thing-build' }],
     // Several stages: jobs: [{ job: 'fetch' }, { job: 'build', dependsOn: ['fetch'] }]
   };
   export default workflow;
   ```
   Optional manifest fields: `category` (its group on the workflows page: `second-brain`,
   `recommendations` or `regular-maintenance`), `idempotencyNote`, `maxConcurrency`,
   `notifyEnabled`, `after`, `expectedMinutes` (required in practice for a workflow that runs
   for 15 minutes or more: see "Quiet hours" below), and `repeatUntilStable` with `maxCycles` /
   `cycleSleepMs` / `minAttempts`.
3. That is all the wiring. Jobs, workflows and services are discovered by filename
   (`*.job.ts`, `*.workflow.ts`, `*.service.ts`), recursively. There is no registry to edit.
4. Route the workflow's data dir through `resolveWorkflowDataDir` in its `config.ts`, write its
   `CLAUDE.md` (with a stage, inputs and outputs table), and add it to the table above and to
   `README.md`.
5. Restart the daemon with `scripts/safe-restart.sh` and check the log: a broken definition stops
   the daemon from starting and says why.

The rules a stage must follow (idempotency, logging, item loops, the ledger, paid calls, paths,
folder layout, private workflows) are in `src/workflows/CLAUDE.md`. Read it before writing one.

**Adding a service:** create `src/services/<name>.service.ts` with `defineService()`. See
`src/services/CLAUDE.md`.

## Conventions

One line each. The linked doc has the reasoning and the detail.

Code:

- TypeScript, ESM, **NodeNext**: always use `.js` extensions in relative imports, even for `.ts`
  files.
- **Any broken definition is fatal at load, and all of them are reported together.** The registry
  collects every problem (a file with no valid default export, a duplicate name, an invalid DAG,
  an unknown member, a job in more than one workflow or in none (`sharedJobNames`,
  `orphanJobNames`), a bad `after`) and throws once.
- **No workflow-level properties on a job.** No `schedule`, `enabled`, `instructions` or run-now.
  `/jobs/[name]` is a read-only member view. You run and enable a workflow.
- **A stage never sends a push itself.** It calls `ctx.announce` with the content, for something
  the owner would want to read. Never announce that a run finished. (`src/workflows/CLAUDE.md`)
- **Log verbosely** through `ctx.log` and report progress per item. That is the whole visibility
  story. (`src/workflows/CLAUDE.md`)
- **Jobs are idempotent.** Item loops use `eachItem`, record outcomes in the ledger, and fail
  their own run if any item failed. (`src/workflows/CLAUDE.md`)
- **Save, then mark done.** Never mark an item done before the file that carries its data is
  saved. Hand-off files are written with the atomic helpers in `src/engine/fsjson.ts`.
- **Paid and rate-limited calls go through `callService`,** which is the only spend governor for
  them. Never exceed a service's monthly cap. Before soft-stopping on a provider error, check
  `isPermanentProviderFailure`. (`src/services/CLAUDE.md`)
- **Job resources are job-local** (`src/workflows/<name>/data/`, gitignored), output files live
  under `data/out/`, and the repo holds no absolute paths to other folders on the machine.
- **A reset archives, it never deletes output.** "Clear output data" moves a workflow's `data/out`
  and ledger rows to `data/archive/<timestamp>/`. A stage that pays per item also keeps what it
  paid for outside `data/out` and reuses it, so a reset never costs a second call.
  (`src/api/CLAUDE.md`, `src/workflows/places/CLAUDE.md`)
- **All SQL goes through `src/db/store/`.** A transaction that reads before it writes must be
  `.immediate()`. `schema.sql` must never index or constrain a column that a migration adds.
  (`src/db/CLAUDE.md`)
- **The engine imports nothing from the application.** When it gains a capability, add or extend a
  scenario. (`src/engine/CLAUDE.md`)
- **A dashboard override is provisional.** Schedule, concurrency, notify, job timeout and service
  limits can be edited from the dashboard, which sets an `_overridden` flag so a code sync keeps
  the edit. Once an override has been stable for two weeks, fold it into the code default and
  clear the flag. `overrides-audit` reports the stale ones. (`src/api/CLAUDE.md`)
- **Every mutating API endpoint is a `POST` behind the loopback / token guard** and validates its
  body. (`src/api/CLAUDE.md`)
- **Quiet hours: a long workflow runs at night.** A workflow that takes 15 minutes or more
  declares `expectedMinutes`, and its schedule must then start and finish inside
  `LOCALJOBS_QUIET_HOURS` (default `02:00-07:00`), so a long run never blocks a daemon restart
  during the day. The registry and the schedule endpoint both refuse a breach.
  (`src/core/CLAUDE.md`)

Checks:

- **Run the checks on every change:** `npm test` and `npx tsc --noEmit`, plus
  `npm --prefix dashboard run build` for UI changes. Add unit tests for new behaviour as you
  build it (`*.test.ts`). Never declare done on red.
- **Tests can never touch production data.** `src/config.ts` detects a test run (`isTestEnv`) and
  redirects the database (`resolveDbPath`) and every workflow's data dir
  (`resolveWorkflowDataDir`) to scratch. Never hardcode `data/jobs.db` in a test, and never write
  a stage test that calls a `run*()` writer for a workflow whose config skips that guard.
- **Dashboard changes need eyes.** Build, run `node dashboard/scripts/mobile-check.mjs`, run
  `node dashboard/scripts/visual-check.mjs` and look at the screenshots, and update
  `_dashboard-harness.mjs` when the surface changed. (`dashboard/CLAUDE.md`)

### Always restart what you changed

A change is not live until you restart. The daemon loads its code at startup and the dashboard
serves a prebuilt bundle.

- **`src/` (daemon or jobs):** restart the daemon with **`scripts/safe-restart.sh`**, never a bare
  `launchctl kickstart`. A restart hard-kills any in-flight workflow run, which has interrupted
  three real runs. The script refuses while any run is `running` (exit 1, listing them with how
  long each usually takes and when it should finish) and takes `--force` when killing the run is
  the intent. Long workflows are confined to the quiet hours, so outside 02:00 to 07:00 a refusal
  should clear within a few minutes.
- **`dashboard/` (UI):** rebuild and restart it:
  `npm --prefix dashboard run build && launchctl kickstart -k gui/$(id -u)/com.ryankrol.localjobs-dashboard`.
  It is a read-only client, so it needs no guard.

Do it in the same step as the change, so what is running always matches `main`. A data fix in
the database needs no restart, but it must be safe to re-run.

## Ports & services

- **API / daemon:** `http://127.0.0.1:4789`
- **Dashboard:** `http://localhost:4788`
- **Harness backlog dashboard:** `http://localhost:4791` (separate launchd agent)
- **Dashboard test checks:** 4796 (`mobile-check`), 4797 (`nav-check`), 4798 (`visual-check`). The
  band is unique to this repo so a second build loop on the same Mac cannot collide.
- **Spotify login:** 4799, only while `npm run spotify:auth` is waiting for the browser
- launchd agents: `com.ryankrol.localjobs` (daemon) and `com.ryankrol.localjobs-dashboard`.
  Install with `scripts/install-launchd.sh` and `scripts/install-dashboard-launchd.sh`.

## Gotchas

- The in-process scheduler cannot fire while the Mac sleeps. The Mini must stay awake
  (`sudo pmset -a sleep 0 disablesleep 1`).
- Job code is picked up by the next child that spawns, but the daemon (scheduler, executor, API,
  the manifest it synced) only changes on restart. Never leave the two out of step.
- SQLite datetimes are UTC strings without `Z`; the dashboard appends `Z` when parsing (see
  `app/ui.tsx`). Preserve that.
- **Never let a `data/` folder be scanned for code.** The registry, `tsconfig.json` and the test
  runner all skip any directory named `data`. `projects-sync` clones the owner's repos, this one
  included, into `src/workflows/projects-sync/data/repos/`. When that tree was scanned, stale
  copies of jobs shadowed the real ones (lookup is by name) and ran against their own copy of the
  framework and their own database. If a job behaves like old code or writes output somewhere
  unexpected, suspect this first. `registry-find-files.test.ts` is the guard.

## Autonomous build harness (Ralph loop)

An autonomous builder (`.harness/scripts/loop.sh`, design in `.harness/docs/HARNESS.md`) works
through a curated backlog one verified task at a time. The harness lives under `.harness/`,
separate from project source. Never start `loop.sh` or `supervise.sh` yourself: only the owner
does, from their own terminal.

**When you are invoked by the loop**, obey this in addition to everything above:

- **You work directly on `main` in this checkout.** No worktree, no new branch, no push, no
  merge. Build one task, commit it, and stop. The loop pushes and gates on CI.
- **The backlog is shell-owned.** Never edit `.harness/tracking/TASKS.json` (`status` or any
  other field) or the owner's overlay files under `.harness/tracking/` (`reviews.json`,
  `human-done.json`, `manual-fail.json`). Write your attempt notes to
  `.harness/worklog/<TASK>.md` and the result line to `.harness/worklog/.result`.
- **Definition of Done mirrors CI:** `npx tsc --noEmit`, `npm test`, and
  `npm --prefix dashboard run build` for any `dashboard/` change, all green before you commit.
- **Verify correctness; paid calls are allowed, frugally.** The one hard rule is never to exceed
  a service's monthly cap. Prefer cached `data/`, synthetic fixtures and the scratch database
  first, and make a live paid call or scrape only as a last resort, with the smallest sample (one
  or two items). Never skip verification to save money: an unverified task is not done. Record
  `failed:blocked` only when verifying would have to exceed the monthly cap.
- **Privacy guard:** never `git add` anything under a `data/` folder, a `chrome-profile/`,
  `.env*` or a credential file, and never `git add -A` or `git add .`. Stage files by name. To
  publish job code, remove only the relevant code-folder line from `.gitignore` and add the `.ts`
  files by name. The loop's pre-push guard halts the run if a sensitive path is staged.

Outside the loop:

- Add backlog tasks with the `harness-add-to-backlog` skill. Every buildable task carries
  `facets` from `.harness/config/facets.json`, and each task's `do` / `doneWhen` live in
  `.harness/tasks/TNNN.md`, not in the JSON.
- Mark a task done, failed or reviewed through the harness dashboard or
  `.harness/scripts/mark-*.sh`, never by editing a file.
- Do not edit a plugin-owned file under `.harness/` in place. Project changes go in
  `.harness/custom/`.
- The rest (overlays and how they reconcile, the `blocked` status, pairing a chooser task with a
  review task) is in `.harness/CLAUDE.md` and `.harness/custom/CLAUDE.md`.
