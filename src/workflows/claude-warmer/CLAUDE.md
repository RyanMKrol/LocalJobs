# CLAUDE.md: src/workflows/claude-warmer/

Sends one minimal Claude CLI prompt (`"hi"`, on a small Haiku model, `WARM_MODEL` in
`claude-warm.job.ts`) at 06:00 and 16:00 every day (`'0 6,16 * * *'`), through `runClaude` in
`src/services/claude.ts`, which calls the shared `claude-cli` service.

**Why:** Claude accounts have a 5-hour rolling usage window. Firing at 16:00 starts a fresh window
that resets around 21:00, and firing at 06:00 covers daytime starts. By the time you sit down to
do intensive work, the usage window is already a couple of hours old rather than just started,
which lowers the chance of running out of usage mid-session.

There is no local quota cap. The upstream Claude plan enforces its own limit, and a rate or usage
limit is fine: it means the window is already open (outcome `already-active`), and the run
succeeds.

Any other error fails the run. This used to be a warning on a green run, which hid the one
failure that matters: the Claude CLI's login lapses about every four weeks ("Failed to
authenticate: OAuth session expired and could not be refreshed"), and until someone logs in
again every workflow that uses Claude fails. The warm call is the first thing to notice, so when
the error says the CLI is logged out (`isLoginError`) the stage records `login-expired`, sends a
high-priority push titled "Claude login expired", and fails. It repeats at each run (twice a day)
until the login is renewed: run `claude` on the Mac Mini, then `/login`.

The same goes for a subscription the CLI cannot use ("Claude Code can't use your Claude
subscription, usually because a payment is past due", which failed every Claude workflow on
1 December 2026): `isSubscriptionError`, outcome `subscription-problem`, a push titled "Claude
subscription problem". Any other error is recorded as `failed` and fails the run with no push,
since the workflow's run-end push is off.

## How the stage hands over its result (ports)

One stage, in `claude-warm.job.ts` at the folder root (there is no `stages/` folder and no
`contracts.ts`; the artifact type is declared in the same file).

| Stage | Inputs | Outputs |
|---|---|---|
| `claude-warm` | none | `result` (`claude-warm-result`, inline) |

The value is `{ outcome: warmed | already-active | login-expired | subscription-problem | failed,
model, detail?, at }`, so each run's page says how the attempt went. It is written before a failing run throws. There
is no ledger and no `data/` folder.

`timeoutMs: 60_000`, `maxRetries: 0`. Not limitable. The manifest sets `maxConcurrency: 1` and
`notifyEnabled: false`: a twice-daily ping is not worth a push on every run. The two pushes above
are sent by the stage itself, so they go out with that switch off.

The logic is `warm(ctx, deps)` in `claude-warm.job.ts`. `claude-warm.test.ts` calls it with an
injected `runClaude` and `push`, so it never calls the real CLI or sends a real push.
