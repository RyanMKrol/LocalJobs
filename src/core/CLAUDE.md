# CLAUDE.md: src/core/

What the application's workflows share that is not about running workflows, plus the scheduler,
which is the daemon's glue between the registry and the engine. Nothing here belongs to one
workflow.

| File | What it is |
|---|---|
| `plex-client.ts` | Plex and TMDB connectivity for every Plex-touching workflow |
| `plex-posters.ts` | Reading and setting a poster's lock, what poster is selected, and the libraries whose posters are left alone |
| `browser.ts` | The shared headless-browser launch for reputation-gated scrapes |
| `services.ts` | `callService`, the shared rate-limit and quota middleware (rules in `src/services/CLAUDE.md`) |
| `run-notifications.ts` | Decides what a finished run is worth telling, and sends it as one push |
| `notifier.ts` | Sends a push through ntfy, plus a macOS notification |
| `scheduler.ts` | croner triggers for scheduled workflows |
| `quiet-hours.ts` | The rule that a long workflow is scheduled inside the quiet hours |
| `log-timestamps.ts` | Puts the time (UTC) in front of every line the daemon prints. The daemon's first import, and never imported by a child process, whose stdout is JSON lines. An error Node prints itself while loading has no time |
| `home-release.ts` | Whether TMDB says a film or a TV season is out at home (streaming, digital, disc or TV) in any country. Used by `missing-movies` and `missing-tv-seasons` |
| `recommender/` | The stages the film and TV recommender workflows share (see `src/workflows/movies/CLAUDE.md` and `tv-recs/CLAUDE.md`) |
| `dates.ts` | Date helpers |
| `types.ts` | Re-exports the engine's types and defines `ServiceDefinition` |

Three tests here guard repo-wide rules: `gate-coverage.test.ts` (every edge carries data),
`job-membership.test.ts` (every job is in exactly one workflow) and
`root-inputkeys-service.test.ts` (a job with `inputKeys()` names its service).

## Plex client (`plex-client.ts`)

Used by eleven workflows (`missing-tv-seasons`, `tv-recommendations`, `movie-recommendations`,
`missing-movies`, `plex-space-saver`, `plex-language-fix`, `plex-profiles`, `plex-library-guard`,
`plex-rename`, `plex-poster-backup`, `plex-poster-lock`) and owned by none of them.

- `plexGet`, `tmdbGet` and `resolvePlexHost` are the reads. `plexPutStreams` and
  `triggerButlerBackup` are the mutating calls `plex-language-apply` uses.
- Every Plex read or mutation goes through `callService('plex', …)`, which gives call counts and
  per-job consumer tracking on the Integrations page.
- Shared helpers, so no workflow re-declares them: `PlexAllResponse<T>` (the
  `{ MediaContainer?: { Metadata?: T[] } }` shape), `fetchSectionMetadata<T>` (a
  `/library/sections/<n>/all` listing, itself routed through the service), and `extractTmdbId` /
  `extractTvdbId` / `extractImdbId`, which pull an id off a title's GUID and return `null` when it
  is absent. They never guess.
- `plexRefreshSection` triggers a targeted rescan (`GET /library/sections/<n>/refresh?path=`). It
  is a mutation trigger and is never cached. Added for `plex-rename`.
- `plexGetBinary` fetches a poster's bytes. `plexPostBinary` uploads one: a mutating call used
  only by the manual `scripts/plex-posters-restore.ts`.

### Finding the server again

The Plex server gets its address by DHCP, so a hardcoded `PLEX_HOST` goes stale.
`resolvePlexHost` confirms the configured host first and otherwise scans the local LAN for a live
Plex, healing the address.

A configured host that does not answer the quick probe (1.5s) is not written off. A patient probe
of it (`PLEX_WAKE_TIMEOUT_MS`, 30s) runs beside the scan and whichever finds a server first wins.
A server that had been idle all night was slow to answer its first request, so the first Plex call
of a night-time run used to fail as "Plex unreachable" and only the retry got through (most
mornings for `plex-rename-discover`). Tests: `plex-client.test.ts`.

## Posters (`plex-posters.ts`)

Built on `plex-client.ts`. `plex-poster-backup` uses it for reads only; `plex-poster-lock` and
`plex-rename` also set locks. `PLEX_POSTER_IGNORE_LIBRARIES` lists the libraries to leave alone.

## Browser (`browser.ts`)

Any job that drives a real browser to scrape a reputation-gated site (Cloudflare and the like)
launches through `launchPersistentBrowser`, not an inline `chromium.launchPersistentContext`. It
packages what has been learned:

- a persistent on-disk profile, which keeps the clearance cookie across pages and runs
- the real Chrome channel, falling back to bundled Chromium
- an anti-automation flag and a realistic user agent, viewport and locale
- cleanup of stale `Singleton*` lock files

The block is based on rate and reputation, not per-request detection, so this helper owns only the
launch. The job still paces its requests with a jittered minimum interval, ideally through a
shared service (the `fragrantica` service does the spacing). `jitteredDelayMs` is for a job that
paces its own loop. `perfumes/stages/fetch.ts` is the worked example.

The profile is shared at the framework level: `data/chrome-profile/`
(`LOCALJOBS_CHROME_PROFILE` to override), exported as `defaultChromeProfileDir`. Every scrape job
uses it, so each benefits from the cookies the others accumulated. Do not define a job-local
profile path.

## Notifications (`run-notifications.ts`, `notifier.ts`)

A push has to be worth reading. The engine hands every settled run to `settleRun`, which is the
only place that decides whether to send one:

| The run | What is sent |
|---|---|
| A stage announced something (`ctx.announce`) | The announcement, with its content |
| `partial` or `failed` | What broke: each failed stage with its error, up to eight failed items, the counts |
| `partial` or `failed`, and the same problem was already pushed | Nothing, then a reminder once a week until it is fixed |
| `success` or `skipped` with nothing announced, or `cancelled` | Nothing. The run's log says "No notification sent" |

- A run sends at most one push. News and a problem in the same run are put together, under the title
  and priority of the more urgent one.
- **What "the same problem" means.** A problem is a set of parts: each failed stage with its error
  (numbers ignored) and each failed item. A run with a part not seen before is pushed at once. The
  memory is one row per workflow in `workflow_problems`. A `success` or `skipped` run clears it, so
  the next failure counts as new. A limited run does not clear it, because it did not look at
  everything.
- **Nothing is lost when ntfy is down.** A message is saved in the `notifications` table first and
  marked sent afterwards. The daemon tries unsent ones again shortly after it starts and every ten
  minutes. `ctx.announce` saves the message in the same transaction as the ledger rows that say
  "already announced", so the two cannot disagree.
- A job with `quietFailure: true` still makes its run `partial`, but is left out of the push. It is
  for a stage that only reports a problem another workflow has already pushed about
  (`vault-sync-check-sources`).
- The dashboard's Notifications switch (or `notifyEnabled: false`) mutes a workflow completely. What
  its stages announced is dropped, not kept for later.
- A body is kept under 3,800 bytes, cut at the end of a line, because ntfy turns anything over 4,096
  into an attachment the phone does not show.
- `workflowNotificationBody` in `notifier.ts` writes the roll-up and counts lines
  (`N done · N failed · N not attempted · N stuck`, empty fragments left out). A tally lookup can
  never block a push: on any throw the body falls back to the roll-up line.
- `push` in `notifier.ts` is the sender. Four workflows call it directly, outside all of the above:
  `claude-warmer` (the Claude login alert), `padel-alerts` (its own status alert),
  `spotify-plays` (the login, or plays that may have been missed) and `spotify-watch` (polling has
  stopped). They run several times a day and each remembers what it already told. All but
  `spotify-watch` have run notifications switched off. Anything else uses
  `ctx.announce`.

## Scheduler (`scheduler.ts`)

- Only workflows are scheduled. A job never gets its own cron.
- Each cron is registered from the effective schedule in the database (a dashboard override when
  set, else the synced manifest value). `rescheduleWorkflow(name, schedule)` re-registers a live
  cron after an edit, with no restart.
- `enabled` is checked when the cron fires.
- It runs in-process, so nothing fires while the Mac sleeps.

## Quiet hours (`quiet-hours.ts`)

The daemon cannot be restarted safely while a run is in flight, so a long run blocks every deploy
for as long as it lasts. The quiet hours (`LOCALJOBS_QUIET_HOURS`, default `02:00-07:00`, local
time) are the part of the night set aside for long runs.

- A workflow that takes a quarter of an hour or more declares `expectedMinutes` on its manifest.
  Every scheduled start of such a workflow must fall inside the quiet hours with that many minutes
  left before they end (`scheduleProblem`). A short workflow, or one with no schedule, is not
  restricted.
- The registry checks each manifest at load, and a breach stops the daemon like any other broken
  definition. The schedule endpoint checks a dashboard edit and answers 400.
- Nothing measures a run to see whether its workflow should have declared `expectedMinutes`. When
  a run that blocks a restart turns out to be long, `scripts/safe-restart.sh` says how long that
  workflow usually takes; that is the cue to declare it and move it.
- A manual run can start at any time. The rule is only about schedules.
- `plex-language-fix` is the only workflow that declares it today (125 minutes, at 02:00).
