# CLAUDE.md — src/services/

## Services are a daemon-wide concern

A service is an external dependency called from more than one job (Gemini, Google Places,
Fragrantica, the Claude CLI). Its rate limit and quota are coordinated globally by service name,
through the SQLite `service_usage` meter, so a service is not owned by any one workflow.

- Each service is `src/services/<name>.service.ts`, default-exporting a `ServiceDefinition`. The
  registry discovers it by filename. It also still scans `src/workflows/`, so a private job may
  colocate a service it owns.
- Each is self-contained: it owns its limits, reads them from env with sensible defaults, and
  imports nothing from any workflow's `config.ts`.
- The `daily = monthly / 30` spend-cap rule for paid, daily-scheduled services lives here
  (`DAILY_SPEND_DIVISOR` and `dailyFromMonthly` in `lib.ts`), not in a workflow config.

## Calling a service: `callService`

Jobs call the API through `callService(name, fn)` from `src/core/services.ts`. It coordinates
rate limits and quotas across all job processes and is the sole spend governor for those calls.

- A hit day or month quota throws `QuotaExceededError`. The caller catches it to stop the run
  gracefully; the item is left un-done and the next run resumes.
- The service quota is the single source of truth. A job must not also stack a per-job
  `job_usage` cap on calls that already go through a service: it shadows the soft stop and
  double-meters. The places paid jobs (`places-enrich` through `google-places`, `enrich-with-llm`
  through `gemini`) govern spend purely by their service quota. The per-job meter is for a call
  that is not routed through a service.
- Concurrency does not loosen this. The meter is shared across processes, so limits hold however
  many stages run at once.
- When moving an existing job onto a service, top up `service_usage` from its historical
  `job_usage` once with `scripts/backfill-service-usage.ts`, so the month's count carries over.

`gemini.service.ts` and `fragrantica.service.ts` are the worked examples.

### A graceful stop is for a ceiling that heals

Stopping gracefully on an upstream 429 or `RESOURCE_EXHAUSTED` is right for a rate limit or a
daily quota window: both heal unattended. It is wrong for a drained prepay balance, a revoked key
or a suspended account, none of which ever heal. Google returns both through the same door (HTTP
429 plus `RESOURCE_EXHAUSTED`), with only the human-readable message telling "slow down" from
"your prepayment credits are depleted".

So any stage that soft-stops on a provider error must call `isPermanentProviderFailure(err)`
(`src/core/services.ts`) first and `throw` when it matches. A permanent failure has to fail the
run loudly, so the push is an error at high priority and names the cause. The places
`enrich-with-llm` stage once folded "credits depleted" into its rate-limit regex and soft-stopped
every night for 18 nights, reporting success while a 514-item backlog sat untouched.

The predicate matches phrases an operator can act on (depleted credits, insufficient funds,
billing disabled, invalid or revoked key, suspended account). It does not match the bare word
"billing", because Google puts a billing docs URL in ordinary quota messages.

## Limits are seeded by code and editable from the dashboard

`ratePerMinute`, `dailyCap` and `monthlyCap` from the definition seed the `services` row on sync.
The Integrations page can edit them (`POST /api/services/:name/limits`, `updateServiceLimits`).
An edit sets `limits_overridden = 1`, and from then on a code sync keeps the owner's values while
`description` and `paid` still refresh. `callService` enforces the effective limit
(`effectiveLimits` in `core/services.ts`: the override when set, else the code default), so an
edit applies to the next call. `minIntervalMs` and `maxJitterMs` are code-only.

An override is provisional. Once it has been stable for two weeks, fold it into the definition
and clear the flag (see `src/api/CLAUDE.md`).

## Consumers

`callService` upserts a `service_consumers` row (service, job, `last_used`) each time a job calls
a service. The job name comes from `process.argv[2]`, which the child entrypoint always receives.
`GET /api/services/:name/consumers` returns them grouped by workflow for the Integrations page.

## Category

A service's `category` is a grouping label for the Integrations page, owned by the definition:
`syncService` refreshes it on every sync and there is no override or edit endpoint. Values in
use: `api` (most services), `cli-tool` (`claude-cli`, `vercel`), `website-scrape`
(`fragrantica`), `local` (`fs`). A definition with none is `uncategorized`.

## Shared helpers in this folder

- `lib.ts`: `defineService()`, `envInt()`, and the spend-cap math.
- `claude.ts`: the Claude Code CLI helper (`runClaude`, `extractJsonObject`). It gates every call
  through the `claude-cli` service and reads `LOCALJOBS_CLAUDE_BIN` / `LOCALJOBS_CLAUDE_TIMEOUT_MS`
  from env. Also `runClaudeWithRepoAccess` (the CLI with read-only access to one checked-out repo,
  used by `projects-sync`) and `salvageFrontmatterMarkdown` / `unfenceMarkdown` (clean a reply
  that came back fenced or prefixed with commentary). Every Claude-calling workflow uses it.
- `openfigi.service.ts`: free, read-only ISIN to ticker resolution through Bloomberg's OpenFIGI
  mapping API (https://www.openfigi.com/api/documentation). `OPENFIGI_API_KEY` is optional and
  raises the free-tier rate limit.

## Authoring a service — use `defineService()`, not a hand-rolled object (T569)

Every `*.service.ts` in this directory builds its exported `ServiceDefinition` via
`defineService()` from `./lib.ts` — a **declarative** ~10-line block instead of a
hand-rolled object literal with inline `Number(process.env.X ?? default)` reads.
`defineService()` is the required authoring path for any NEW service too. Why:

- **Every numeric env read goes through `envInt()` (fail-loud), never a bare
  `Number(process.env.X ?? default)`.** The historical bug: `Number('2,000')` is
  silently `NaN`, which then flows into rate/quota math as a silent no-op limit —
  a poisoned `.env` value could quietly disable a spend cap. `defineService()`
  makes this structurally impossible: every numeric field resolves through
  `envInt(varName, fallback)`, which throws immediately at module-load time,
  naming the bad var, on an empty string, a non-numeric value, or a negative
  number.
- **`rateLimitSource` is a required field** (a TypeScript compile error to omit
  it) — a service can never silently ship without documenting where its
  rate/quota numbers came from (a vendor's published docs vs. our own
  conservative estimate vs. an empirically-tuned guess — see any service file for
  the worked convention).
- **Env var naming — `envPrefix` vs. bespoke `{ env, fallback }`.** Most fields
  just need `envPrefix: 'FOO'` and `{ fallback: N }`, which derives the
  conventional name (`FOO_RATE_PER_MIN`, `FOO_DAILY_CAP`, `FOO_MONTHLY_CAP`,
  `FOO_MIN_INTERVAL_MS`, `FOO_MAX_JITTER_MS`, `FOO_TIMEOUT_MS`,
  `FOO_CACHE_TTL_MS`). A service that predates this convention and keeps a
  pre-existing bespoke env var name (e.g. gemini's `PLACES_LLM_MONTHLY_CAP`,
  fragrantica's `PERFUMES_FETCH_DELAY_MS`) uses `{ env: 'EXACT_NAME', fallback }`
  on that one field instead — see `gemini.service.ts` / `fragrantica.service.ts`
  for the worked examples. A field with no env override at all (rare — e.g.
  `plex.service.ts`'s `timeoutMs: 300_000`) can just be a plain resolved number.
- **`dailyCap: 'monthly/30'`** (as the bare field or a `{ fallback: 'monthly/30' }`)
  resolves to `dailyFromMonthly(resolvedMonthlyCap)` — the standard sentinel for a
  PAID, daily-scheduled service (see `gemini.service.ts` / `google-places.service.ts`
  / `dynamodb.service.ts`); `caps.test.ts` is the regression guard that this
  invariant holds.
- A service with **no meaningful rate/quota to model** (a local resource the
  owner controls — `fs.service.ts`, `plex.service.ts`) simply omits the numeric
  fields; `defineService()` leaves them `undefined`, and `callService`'s existing
  "no limit configured" branch falls through to pure call-count metering.

`src/services/lib.test.ts` is `defineService()`'s own unit suite (env-prefix
resolution, bespoke `{ env }` overrides, the `monthly/30` sentinel, the required
`rateLimitSource` compile-error). `src/services/effective-limits-snapshot.test.ts`
pins every service's EFFECTIVE limits to a frozen snapshot plus a poisoned-env
regression case — update the snapshot in the SAME change as any deliberate limit
change, never as an unexamined side-effect of refactoring.

## Client-helper convention: split-file is the go-forward standard for NEW services (T569)

A service file may need real client logic beyond the declarative `ServiceDefinition`
— a lazy-initialised SDK client, fetch/normalize helpers, injectable fetchers for
tests. **For any NEW service, put that client logic in a SIBLING file** (e.g.
`foo-client.ts` next to `foo.service.ts`), keeping `foo.service.ts` itself down to
the doc comment + the `defineService()` call + its export. This keeps the
registry's auto-discovery scan (`*.service.ts`) honest — a service file stays a
small, readable declaration of WHAT is rate/quota-governed, not a mix of that and
HOW the client works.

**The three existing services with client logic colocated in the `*.service.ts`
file itself — `trading212.service.ts` (~230 lines), `dynamodb.service.ts` (~180),
`openfigi.service.ts` (~80) — are deliberately NOT being split.** This was an
explicit owner decision (2026-07-12): only their `ServiceDefinition` object was
migrated onto `defineService()`; the fetch/normalize/client-init functions stay
exactly where they are. Do not refactor these three into split files as a
"cleanup" — that would be an unreviewed, out-of-scope change to files the owner
chose to leave alone. The split-file convention above applies going forward, to
services added from here on.

## 🚫 Broker / trading-account services are READ-ONLY, always (non-negotiable)

Any service defined in this directory that talks to a stock/investment broker or
trading-account API — starting with `trading212.service.ts`
(https://docs.trading212.com/api) — must be **strictly read-only**. This applies
to every broker integration added here, present or future, not just Trading212:

- **No mutating request of any kind.** No `POST`, `PUT`, `PATCH`, or `DELETE` call
  to a broker API. Only `GET`/read endpoints (portfolio holdings, prices, account
  value, order history as data) are permitted.
- **No account mutation.** No placing, cancelling, or modifying an order; no
  transfers; no account changes — nothing that could move money or change state on
  the broker side.
- If a task or job would require a mutating call to accomplish its goal, that's a
  sign the task is out of scope — stop and flag it rather than making the call.

This is a local reinforcement of the identical rule in the root `CLAUDE.md`
("Broker / trading APIs are READ-ONLY, always"). It's repeated here because Claude
Code loads the nearest `CLAUDE.md` when working directly inside `src/services/`, so
the rule surfaces automatically to any future session or agent touching a service
file in this directory — not just one that happened to read the root doc first.

For the Trading212 integration specifically, the canonical API reference is
https://docs.trading212.com/api.

## 🚫 DynamoDB write functions are disabled by default

`dynamoPut`, `dynamoDelete`, and `dynamoBatchWrite` in `dynamodb.service.ts` are
intentionally neutered — each throws an explicit "disabled" error immediately on
call, for every input, and never reaches the AWS SDK. Only the read helpers
(`dynamoGet`, `dynamoQuery`, `dynamoScan`) are live. This mirrors the broker
read-only rule above, scoped to these three named functions rather than a whole
external integration: nothing in this repo currently calls them, and re-enabling
any of them requires the owner to deliberately restore the real function body as
a reviewed change — not something a future job can silently opt back into.
