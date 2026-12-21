# CLAUDE.md: src/engine/

Everything that makes a workflow run: the DAG, ports, the executors, the child runtime, and the
helpers stages use to write data safely. Read `README.md` in this folder first. It describes the
package for someone new to it, lists the scenarios, and explains fault injection. This file holds
the rules for changing the engine and the run-time behaviour worth knowing before you do. The
ports rules that stage authors need are in the root `CLAUDE.md` ("Ports").

## The package boundary

- **One-way dependency.** No file here imports a workflow, a service, the job registry, the API or
  the notifier. It may import only its persistence layer (`src/db/`) and process config
  (`src/config.ts`). `boundary.test.ts` fails the suite on any other outward import.
- **The application plugs in through a host** (`host.ts`): `configureEngine({ getJob, notify })`.
  The engine asks the host for the jobs a workflow names and hands it each settled run. It never
  enumerates jobs or sends a notification itself. `src/workflows/registry.ts` installs the host
  when it loads.
- **One public entry point.** Workflows import from `index.ts`. The other files are internal.
  `src/core/types.ts` re-exports the engine's types, so older
  `import type { … } from '../core/types.js'` lines keep working.
- **Tested with fixture stages, not real workflows.** Engine tests import
  `testing/fixture-host.ts`, which installs a host backed by an array of fixture jobs and captures
  notifications.
- **When the engine gains a capability, add or extend a scenario for it.** `scenarios/` holds
  made-up workflows (`*.scenario.ts`, exporting `jobs`) and the tests that run them for real: the
  executor in the test process, each stage in its own child process through the production child
  runtime (`testing/fixture-runner.ts` loads the module named in `LJ_SCENARIO_MODULE`). There is
  one scenario per workflow shape: `linear`, `fan-in`, `diamond`, `item-pipeline`.
  `testing/scenario.ts` is the harness (`setupScenario`, `run`, `start` / `until` for mid-run
  assertions, a `RunReport` to assert on, a control file to make a stage misbehave for one run).

Do multi-file engine work in a git worktree and fast-forward `main` only at a green commit, then
restart. A child process compiles and runs whatever is on disk when it spawns, and one spawns
every hour.

## Files

| File | Responsibility |
|---|---|
| `index.ts` | The public surface: what workflows import |
| `types.ts` | The engine's types (jobs, workflows, runs, gate results) |
| `host.ts` | `configureEngine` / `EngineHost`: how the application supplies its jobs and receives settled runs |
| `ports.ts` | The stage contract: `ArtifactType` and its constructors, `defineStage`, `StageContext`, and the pure binding and validation (`bindWorkflowPorts`, `validateWorkflowContracts`, `portGates`, `workflowMode`). No database, and no I/O beyond an artifact's own `read` |
| `stage-runtime.ts` | Child side of ports: builds a stage's context (`ctx.run` / `input` / `inputs` / `output` / `announce`), records what it commits, and runs the end-of-run sweep |
| `resolve-inputs.ts` | Daemon side of ports: `resolveInput` and `uncommittedOutputs` |
| `dag.ts` | Build and validate topological order, cycle detection, `executeDag` (honours an `AbortSignal`), the `Gate` type, `gateFailurePrefix`, `classifyGates` |
| `workflow-executor.ts` | Orchestrates a workflow run: stages in DAG order, gates, `after` waits, resume, retries, cycling, the active-run registry and `cancelWorkflowRun()`, the one-active-run guard |
| `executor.ts` | Spawns one child, parses its events, enforces timeout, retries and overlap prevention, and kills it on cancel |
| `child-main.ts`, `protocol.ts` | The body of the child process; `ENGINE_PROTOCOL`, the child-protocol version |
| `resume.ts` | `planResume`: which stages of an earlier run can be reused, and why each of the others runs again |
| `reporting.ts` | A stage's (or the whole workflow's) Inputs & Outputs for one run, from what the engine recorded: `stageIo`, `artifactItems`, `latestProductArtifacts` |
| `items.ts`, `checkpoint.ts`, `fsjson.ts`, `hash.ts` | The item loop and snapshot ledger; save-then-mark; atomic file helpers; SHA-256 of a file and a listing fingerprint for a directory |
| `retention.ts`, `faults.ts` | The daily trims (old per-run detail, log lines, unchanged item rows, service call counts, saved responses); fault injection for a real run |
| `testing/` | `context.ts`, `announce.ts`, `fixture-host.ts`, `fixture-runner.ts`, `scenario.ts` |
| `scenarios/` | Fixture workflows and the tests that run them end to end |

## Processes

- The daemon is the only long-lived process. Each stage attempt runs in its own child, spawned
  with `tsx` from the checkout (`executor.ts`), so a hang or crash cannot take the daemon down and
  a timeout can hard-kill it (SIGTERM, then SIGKILL).
- A child runs the code on disk; the daemon runs the code it started with. The daemon passes
  `LOCALJOBS_ENGINE` (its child-protocol version, `protocol.ts`) to every child, so a stage that
  needs newer engine support can fail with "restart the daemon" instead of half-working.
- The executor also sets `LOCALJOBS_WORKFLOW_RUN_ID` and `LOCALJOBS_RUN_ID` for every child. The
  ledger uses them to attribute rows to a run and an attempt, and the child loads the run's
  selected roots through the first.
- `child-main.ts` is the body of the child (`runJobProcess`). `src/runJob.ts` only supplies the
  registry lookup, so tests run fixture stages through the same code.
- On startup the daemon reaps orphans, member runs first and then workflow runs. A reaped run gets
  an `end_reason`, a duration, a log line, and a row for each stage that never started.

## Run lifecycle

### Starting: one active run per workflow

A workflow may have only one run active at a time. Different workflows still run concurrently.
`runWorkflow` is the authoritative guard: it checks `workflowRunInProgress(name)` and claims the
name in the in-process `startingWorkflows` set with no await between the two, before its first
await, so two near-simultaneous starts cannot both pass. The loser returns
`{ skipped: true, reason: 'already running' }`. The claim is held for the whole run and released
in a `finally`.

`workflowRunInProgress(name)` is `startingWorkflows.has(name) || hasActiveWorkflowRun(name)`: the
in-process claim plus the database's `running` check, which catches a run still going from an
earlier tick. The API returns 409 on the same test.

### The run row exists before discovery

`runWorkflowInner` creates the `workflow_runs` row up front (status `running`, `run_limit` set,
`selected_roots` null), then runs `inputKeys()` for a limited run, then freezes the roots onto the
row with `setWorkflowRunSelectedRoots`, all before any stage spawns. So a run is visible and
cancellable during a long discovery scan, and a scan that throws fails that row.

The earlier order (scan, then create the row) meant a limited `plex-language-fix` run, whose
`inputKeys()` walks the whole library, produced no run at all for the length of the scan while
holding the one-run lock, so every manual start in that window was refused with 409 and the
workflow looked as if it would not start. `isWorkflowStarting` and the "Starting…" indicator are
now effectively always false and are kept only for the tiny gap between the claim and the row.
A limited run of a workflow whose `inputKeys()` and root stage walk the same source walks it
twice; that is a per-workflow cost.

How roots are selected is in `src/db/CLAUDE.md` ("Limited runs").

### Waiting for other workflows (`after`)

`WorkflowDefinition.after` names workflows this one reads the output of. When a run starts,
scheduled or manual, and any of them has a run in progress, the new run holds back before its
first stage, discovery included, until they finish (`waitForWorkflows` in
`workflow-executor.ts`). The run row already exists, so the wait shows as log lines ("Waiting for
places to finish…") and can be cancelled.

It is a guard, not a trigger: the workflow still starts on its own schedule and does not look at
how the other run ended. It checks every `LOCALJOBS_AFTER_POLL_MS` (15s) and after
`LOCALJOBS_AFTER_MAX_WAIT_MS` (3 hours) logs a warning and starts anyway. The registry refuses an
`after` that names an unknown workflow, the workflow itself, or a circle (`afterProblems`).
`vault-sync` uses it for its five sources.

### Parallelism

`executeDag` launches every ready stage (all dependencies succeeded) up to a concurrency cap. The
default is 4 (`DEFAULT_WORKFLOW_CONCURRENCY`). A manifest sets `maxConcurrency` to change it, or
`1` to force strict sequential order. Stages beyond the cap queue. A strictly linear workflow is
unaffected, since only one stage is ever ready.

`runWorkflow` reads the effective value fresh each run through
`effectiveWorkflowConcurrency(def)`: the database value (a dashboard override, else the synced
manifest value), else `def.maxConcurrency`, else the default. `0` is
`UNLIMITED_CONCURRENCY_SENTINEL` and maps to `Infinity`, so `executeDag` skips the slot check.

Parallelism does not loosen spend governance. Paid stages go through `callService` and the shared
`service_usage` meter, so rate limits and quotas hold across processes whatever the cap is.

### Gates

A gate is one input binding. Before a stage is spawned, the daemon resolves each of its inputs to
the artifact its producer committed in this workflow run and cycle (`run_artifacts`), from the
producer's final successful attempt only, and confirms the file on disk is still that artifact
(size and mtime, falling back to SHA-256). That is `resolveInput` in `resolve-inputs.ts`.

- Each verdict is recorded in `run_inputs` when it is reached: ok, reason, which committed
  artifact it resolved to, duration.
- Every input is resolved even after one fails, so a fan-in reports all of its bad inputs.
- An input that does not resolve is a gate violation. The consumer never spawns, a first-class
  failed run is recorded (`recordGateFailure`, `outcome_reason = 'gate-failed'`, an error that
  starts with `gateFailurePrefix`), and the failure carries on to the consumer's own dependents.
- The artifact type's `check(value)` runs earlier, in the producing stage, when it commits the
  output: a value that fails is never written and that stage fails.
- After a stage reports success, the daemon verifies again that every declared output was
  committed (`uncommittedOutputs`).

The dashboard's gate state per edge (`passed`, `failed`, `pending`) comes from `gateStatesForRun`
in `src/api/server.ts`, which reads `run_inputs` and falls back to `classifyGates` in `dag.ts`
(which reads the member runs).

### Retries and timeouts

A failed or timed-out attempt is retried after `LOCALJOBS_RETRY_BACKOFF_MS` (default 5s, 30s,
2min; the last value repeats). The wait is cancellable.

### Cancelling

`runWorkflow` registers each run in an in-process `workflowRunId → AbortController` map and
removes it when the run settles. Both the scheduler and the manual run path go through it.
`cancelWorkflowRun()` aborts the run. The signal threads
`runWorkflow → executeDag → runJobForWorkflow → runAttempts → executeAttempt`.

On abort the in-flight child is hard-killed through the timeout kill path (never resolved early,
which would orphan the child), no further stages launch, and the executor records the workflow
run and the killed member run `cancelled`. A cancelled member is terminal and is not retried.
Idempotency means the next run picks up the outstanding work.

### Every stage of every run gets a recorded outcome

A member row carries `status` plus `outcome_reason`, the machine-readable why for anything that is
not a plain success or failure of its own process:

| `outcome_reason` | Meaning |
|---|---|
| `noop` | Ran, nothing to do |
| `stalled` | Ran, had work, completed none |
| `upstream-skipped` | A stage it depends on did not succeed |
| `overlap` | The job was already running; the reason names the holding run |
| `gate-failed` | An input did not resolve |
| `not-started-cancelled` | The run was cancelled before this stage started |
| `orphaned` | The daemon restarted under it |
| `resumed` | Not run: reused from the run this one resumed |

`skipped` alone used to mean four different things. Stages the engine never reached still get a
row saying so, instead of being absent.

### How a run settles: noop, stalled, partial

- A stage that soft-stops (records a `skipped` item because it hit an external ceiling) having
  completed zero items this run is stalled. Every member still returns `success` in that case,
  because the stage caught its own error and stopped politely. `runWorkflow` tracks `stalledJobs`
  beside `noopJobs` (told apart by `jobSoftStoppedThisRun` in `src/db/store/runs.ts`), and a
  non-empty `stalledJobs` downgrades an otherwise clean run to `partial`.
- A genuine "nothing to do" (no advance and no soft stop) settles `skipped`, so an idle night
  raises no alarm.
- An item whose ledger row ends the run as `failed` also makes an otherwise clean run `partial`.
  A stage should fail itself when its items do; this catches one that does not.
- This exists because `places` reported success for 18 nights after its Gemini credits ran out
  while a 514-item backlog went untouched.

### Notifications

`runWorkflow` hands every settled run to the host once, at the end (`handToHost`), and the host
decides whether it is worth a push: `src/core/CLAUDE.md`, "Notifications". The engine's own part:

- `ctx.announce(message, record?)` in a stage saves the message in the `notifications` table, in the
  same transaction as the ledger marks made in `record`. The child never sends anything.
- A workflow whose notifications are off (`effectiveWorkflowNotifyEnabled(def)`: database value, else
  the manifest's `notifyEnabled`, else `true`, read fresh each run) is not handed over. What its
  stages announced is dropped, and the run logs "Notifications disabled…".

### Resuming a failed run

A resume starts a new run of the same workflow that reuses what the earlier run's stages
committed and runs only the rest (`planResume` in `resume.ts`).

- A stage is reused only if it succeeded there, every stage it depends on is reused too, and
  every output it declared is still byte for byte what is on disk. Otherwise it runs normally.
- A reused stage gets a `success` row with `outcome_reason = 'resumed'` and no logs. Its artifacts
  are re-recorded under the new run (`fresh = 0`, note "reused from run …"), so later stages
  resolve their inputs as in any run. Its own inputs are resolved and recorded too, so the gates
  into a reused stage show as passed, not as never checked.
- The new run records `resumed_from` and takes the earlier run's limit and frozen roots.
- Not offered for a `repeatUntilStable` workflow: re-running it already skips finished items.

### Cycling (`repeatUntilStable`)

A workflow with `repeatUntilStable` re-runs its DAG in cycles until `workflowRetryableCount` hits
zero or a whole cycle advances nothing. Each cycle the framework snapshots the member ledger with
`workflowProgressSignature` (row count, summed attempts, retryable count). If a cycle leaves the
signature unchanged and the retryable count did not drop (`noForwardProgress`), the loop breaks
early with a warning that names the fix (unstick or ignore the stuck item). Without this, one
unfindable input (a perfume with no Fragrantica page) made every scheduled run burn all 40 cycles.
`maxCycles`, `cycleSleepMs` and `minAttempts` tune it.

## Ports at run time

- "Succeeded" means "its outputs are committed". `ctx.output(p).write(value)` checks first and
  writes nothing on failure, creating the output's folder if needed. A stage that writes a file or
  directory itself is committed by the end-of-run sweep in `stage-runtime.ts`. A declared output
  not written since the stage became ready fails the stage.
- An output marked `cumulative: true` on a run with nothing new is recorded as carried forward
  (`fresh = 0`). Any other output left alone needs `ctx.output(p).unchanged(reason)`.
- The engine can still run a stage with no ports at all. Its own tests use that to exercise
  scheduling, retries and cancelling without data flow. The registry refuses a real workflow built
  that way.
- `reporting.ts` keeps a frozen mapping (`legacyRow`, `legacyStageIo`, over `stageIoLists` in the
  store) so the pages of runs recorded before the 2026-11 ports migration still render. The older
  `produces` / `consumes` contracts are deleted.
- The rules that bind inputs to outputs are checked at load by `validateWorkflowContracts`, which
  the registry runs.

## Helpers stages use

- `items.ts`: `eachItem`, `softStop` / `SoftStopError` / `FatalStageError` / `ItemFailure`,
  `snapshotLedger`, `successRows`. What `eachItem` does is in `src/workflows/CLAUDE.md`.
- `checkpoint.ts`: `createCheckpoint(save, { every })` holds ledger marks back until the hand-off
  file carrying those items has been saved.
- `fsjson.ts`: `readJsonFile`, `writeJsonFile`, `writeFileAtomic`, `ensureDirs`. Writes are atomic
  (temp file in the same directory, fsync, rename), so a reader sees the whole old file or the
  whole new one. `readJsonFile` throws an error naming the file when it exists but does not parse.
- `testing/context.ts`: `makeTestContext(def, { inputs })` builds a context with the inputs you
  give it and returns what the stage committed, with no workflow run, child process or database.

## Housekeeping

`retention.ts` runs five daily sweeps in the daemon, one after the other: the per-run I/O detail of
old runs (after 90 days), their log lines (six weeks), item rows that recorded no change (7 days),
service call counts (62 days) and saved responses of free services (2 days). See "Retention" in `src/db/CLAUDE.md`. `faults.ts` reads `data/engine-faults.json` to make a
named stage misbehave on a real run and does nothing when the file is absent (README, "Proving a
failure on a real run").
