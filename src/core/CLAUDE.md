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
| `notifier.ts` | Run alerts: ntfy push plus a macOS notification |
| `scheduler.ts` | croner triggers for scheduled workflows |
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

## Notifier (`notifier.ts`)

- `notifyWorkflow` is called once per workflow run, at the end. That is the only push a run
  sends. `notifyStage` is still exported but nothing calls it.
- The body comes from `workflowNotificationBody`: the stage roll-up line plus a counts line
  (`N done · N failed · N not attempted · N stuck`, empty fragments left out) built from
  `workflowRunItemTally` and `workflowStuckCount`. The counts matter: the roll-up alone reads the
  same whether a run processed 500 items or none.
- A tally lookup can never block the push. On any throw the body falls back to the roll-up line.
- A `partial` run is sent as a warning at high priority, a failure as an error.

## Scheduler (`scheduler.ts`)

- Only workflows are scheduled. A job never gets its own cron.
- Each cron is registered from the effective schedule in the database (a dashboard override when
  set, else the synced manifest value). `rescheduleWorkflow(name, schedule)` re-registers a live
  cron after an edit, with no restart.
- `enabled` is checked when the cron fires.
- It runs in-process, so nothing fires while the Mac sleeps.
