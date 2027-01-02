# local-jobs

A personal job runner for a Mac Mini that never sleeps.

Some work doesn't fit a serverless function or a web request. It runs for hours,
drives a real browser, talks to a NAS over SMB, or needs to happen at 5am whether
or not anyone is watching. This is where that work lives: one daemon that keeps
about twenty jobs running on schedule, a record of every run, and a dashboard to
watch it all from the sofa.

It is deliberately small. SQLite, no Docker, no queue, no cloud.

## How it works

```
launchd  ──keeps alive──▶  daemon  ──runs──▶  workflow  ──runs──▶  job
                             │                (a pipeline)      (one step,
                             │                                 own process)
                             ▼
                          SQLite  ◀──reads──  dashboard
```

**The daemon** is the only long-lived process. It wakes up on a schedule, decides
what should run, and records what happened. Nothing else needs to be running for
work to get done.

**A workflow** is a pipeline. Most real tasks are several steps that depend on each
other: fetch the data, check it, transform it, publish it. A workflow describes
those steps and the order they need, and independent steps run at the same time.

**A job** is one step, and it runs in its own process. If it hangs, it gets killed.
If it crashes, it takes nothing else down with it. If it fails, it can retry
without redoing the work it already finished.

**The dashboard** is a window, not a control panel. Jobs run the same whether it is
open or closed.

## What you get

Everything below applies to any job you add, so a new job is mostly just the
interesting part.

**It remembers what it already did.** Jobs that chew through hundreds of items keep
a per-item ledger, so a re-run skips finished work and picks up where it stopped.
Interrupt a job halfway through 5,000 files and the next run continues from 2,501.

**Steps check each other's work.** Each step says what it reads and what it writes,
and what that data should look like. A step is handed what the step before it wrote
in the same run, never a file left over from an earlier one, and a step that
finishes without writing what it promised fails. If a website changes its layout or
an export drops a column, the pipeline stops at that boundary and tells you exactly
what changed, rather than quietly writing bad data to disk.

**Shared APIs get shared limits.** Paid or rate-limited services are declared once,
with a rate limit and a monthly spend cap. Every job that calls one goes through
the same meter, so caps hold no matter how many jobs run at once, and a job that
hits the ceiling stops politely instead of burning through your budget.

**Failures find you, and nothing else does.** A run that fails or leaves items failed
sends one push notification to your phone saying what broke, with the item counts. A
problem that comes back every night is pushed the first time and then once a week until it
is fixed. A run that stopped early without finishing a single item counts as a problem too,
so a job quietly achieving nothing every night cannot hide behind a green tick. A run that
worked is silent unless it found something new for you, such as this month's film
recommendations, and then the notification contains them.

**Nothing runs twice by accident.** A workflow can only have one run in flight. Ask
for a second and you get told, rather than quietly getting two.

**You can run a small slice.** Trigger a manual run limited to a handful of items to
see what a change does before letting it loose on the whole library.

**Everything is inspectable.** Live logs stream as jobs run, every past run is kept
(its line-by-line log for six weeks), and the dashboard shows what each step produced. Every step of
every run records how it ended and why: ran, had nothing to do, was skipped because
an earlier step failed, never started because the run was cancelled.

**A crash can't corrupt a hand-off.** Files passed between steps are written whole or
not at all, and an item is only marked done once its result is safely on disk, so
killing a job at any moment costs a little repeated work and never loses data.

**A failed run can be picked up where it stopped.** Resume a failed run and the steps
that already succeeded are not run again, as long as what they wrote is unchanged.
Eight slow steps that worked are not repeated because the ninth failed.

**One workflow can wait for another.** A workflow that reads another's output can say
so, and its run then holds back while that one is still running instead of reading
files that are half rebuilt.

## What it currently runs

Twenty-seven workflows, all included in this repo as working examples.

### Looking after a Plex library

| Workflow | What it does |
|---|---|
| plex-rename | Renames every file to Plex's canonical convention, so the library can rebuild itself from disk if the database is ever lost. Leaves anything that may still be downloading alone. |
| plex-episode-check | Checks once a week that every TV file is the episode Plex says it is. Switches a show to the episode order its files follow, and corrects the numbers where the proof is complete. |
| plex-library-guard | Watches for silent data loss and sends one urgent alert if the library shrinks or a file disappears. |
| plex-language-fix | Works out each title's real original language and sets the right audio and subtitle tracks. Tells you when a new file doesn't have that language. |
| plex-profiles | Writes a markdown profile for every film and show, with cast, ratings, and technical detail. |
| plex-space-saver | Reports where the disk space actually went, biggest first. |
| plex-poster-backup | Keeps a copy of every poster your library shows, week by week, so chosen artwork can be put back, and tells you when any poster changed and why. |
| plex-poster-lock | Locks the poster of anything new once a week, so Plex's metadata refresh can't swap it. |
| plex-collection-check | Tells you once a week when a film in your library belongs in one of your collections and isn't in it. |
| mount-keeper | Keeps the NAS shares mounted, because macOS drops them and everything else depends on them. |
| missing-movies | Finds collections you own part of, and tells you which films are missing, once they are out to watch at home. |
| missing-tv-seasons | Spots complete seasons of shows you follow that you haven't got yet, once they are out to watch at home. |
| movie-recommendations | Reads your library's taste and suggests films worth adding, monthly. |
| tv-recommendations | The same for television. |

### Keeping a personal archive

| Workflow | What it does |
|---|---|
| places | Turns your Google saved places into proper written profiles of each venue. |
| perfumes | Builds a profile for every fragrance you own, with notes, accords, and a written summary. |
| media-reviews | Pulls your own book, film, TV, and album reviews out of your website's database into markdown. |
| spotify-plays | Keeps a log of everything you play on Spotify, which itself only remembers the last 50 tracks. |
| spotify-watch | Tells you if the Spotify log stops being updated. |
| artist-genres | Makes an Anki card for each new artist you have properly listened to, with three genres to learn. |
| workouts-sync | Syncs your workout history and writes a six-month progress report per exercise. |
| projects-sync | Catalogues your GitHub repos and writes a summary of what each project is. |
| vault-sync | Copies all of the above into your second-brain folder, with names a human would choose, and leaves a `.sync-status.json` saying how fresh each folder is. |

### Housekeeping

| Workflow | What it does |
|---|---|
| vercel-daily-redeploy | Ships a production deploy every third night, so a site can't quietly go stale. |
| claude-warmer | Keeps a usage window warm, so the jobs that need it aren't cold when they run, and tells you when Claude has stopped working (an expired login, a lapsed subscription). |
| overrides-audit | Reminds you about settings you changed in the dashboard weeks ago and forgot to make permanent. |
| padel-alerts | Checks a padel club's timetable every five minutes and emails you, once per session, when one you want has a free place. |

This repo is public. To keep a workflow of your own out of it, add its folder to
`.gitignore`. Every workflow's `data/` folder is ignored already, and secrets live in
`.env`, which is ignored too.

---

## Running it

Two services, both kept alive by launchd, both back after a reboot.

```bash
git clone <this repo> && cd local-jobs
npm install

bash scripts/install-launchd.sh              # the engine

cd dashboard && npm install && npm run build && cd ..
bash scripts/install-dashboard-launchd.sh    # the dashboard

sudo pmset -a sleep 0 disablesleep 1         # schedules can't fire while asleep
```

The dashboard is at `http://localhost:4788`. The API stays on loopback.

To reach it from your phone, put it on a [Tailscale](https://tailscale.com)
tailnet with `tailscale serve --bg 4788`. Never use `tailscale funnel` for this,
which would publish it to the internet.

Day to day:

```bash
scripts/safe-restart.sh    # restart the daemon (refuses while a run is in flight, and says when it should finish)
tail -f data/daemon.out.log   # each line starts with the time, in UTC
```

Settings live in `.env`, documented in `.env.example`. The Spotify play log also needs a login in the
browser, once every six months: `npm run spotify:auth`.

A job process runs whatever code is on disk when it starts, while the daemon keeps the
code it was started with. Restart the daemon after changing anything under `src/`, and
make larger changes in a separate git worktree so a half-finished edit is never picked
up by the next scheduled job.

## Adding a job

A job is a description of itself, what it produces, and a function that does the work.

```ts
const report = jsonArtifact<{ deleted: string[] }>({
  key: 'cleanup-report',
  description: 'The temp files this run deleted.',
  check: (v) => fromChecks([{ label: 'has a list', ok: Array.isArray(v?.deleted) }]),
  summary: (v) => `${v.deleted.length} file(s) deleted`,
});

export default defineStage({
  name: 'cleanup-temp-sweep',
  description: 'Deletes stale temp files',
  timeoutMs: 600_000,
  maxRetries: 3,
  outputs: { report: { artifact: report, location: () => reportPath } },
  async run(ctx) {
    ctx.log('starting');
    ctx.progress(50, 'halfway');
    ctx.output('report').write({ deleted: [] }); // checked, then written whole
    // throw to fail the run
  },
});
```

A job has to declare at least what it writes: that is what the dashboard shows for a
run, and what a later step would be handed.

Then say when it runs, in a workflow of one step. The workflow needs a name of its own,
different from every job's:

```ts
const workflow: WorkflowDefinition = {
  name: 'cleanup-temp',
  description: 'Nightly temp-file cleanup',
  schedule: '0 4 * * *',
  jobs: [{ job: 'cleanup-temp-sweep' }],
};
```

Put both in a folder of their own (`src/workflows/cleanup-temp/`, the job as
`stages/sweep.job.ts` and the workflow as `cleanup-temp.workflow.ts`), restart with
`scripts/safe-restart.sh`, and it appears in the dashboard. There is no registry to update.
A broken definition stops the daemon from starting and says why, so check the log after
the restart.

## How the code is laid out

The part that runs workflows is kept separate from the workflows themselves.
`src/engine/` is the framework: the pipeline graph, the contracts between steps,
running each step in its own process, retries, cancelling, and the record of every
run. It knows nothing about Plex, perfumes or any other job in this repo, and a test
stops it from ever importing one. `src/workflows/` is the jobs, each built on that
framework. `src/core/` and `src/services/` hold what the jobs share with each other.

## Testing

`npm test` runs the whole suite against a scratch database, so it can never touch
real data or real output. Add tests as you add behaviour.

Dashboard changes have two extra checks that drive a real browser, so they run by
hand rather than in CI: `dashboard/scripts/mobile-check.mjs` for phone widths, and
`dashboard/scripts/visual-check.mjs` for screenshots to look at.

## Reading further

`CLAUDE.md` is the index: the architecture, the rules that apply everywhere, and a map
of where the rest is written down. The detail for each area sits next to its code:
`src/engine/`, `src/db/`, `src/api/`, `src/core/`, `src/services/`, `src/workflows/`
and `dashboard/` each have a `CLAUDE.md`, and so does every workflow folder,
describing how that particular one works and why.
