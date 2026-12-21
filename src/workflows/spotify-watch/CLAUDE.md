# CLAUDE.md: src/workflows/spotify-watch/

Every hour, at ten to, this workflow checks that `spotify-plays` is still working. It is separate
because a poll that is switched off, hanging or crashing cannot report that itself.

| Stage | Inputs | Outputs |
|---|---|---|
| `spotify-watch-check` | none | `result` (`spotify-watch`, inline: `not-connected`, `ok` or `late`) |

It reads `lastGoodPollAt` and the last error from the poll's own `data/status.json`, through
`readPollStatus` in `spotify-plays/stages/poll.ts`. It never contacts Spotify.

- **Late** means no good poll for two hours (`lateAfterMs`). The push goes out only if the next check
  finds the same thing, which is about three and a half hours after the last good poll. The wait is
  there for the Mac waking from sleep, when every poll looks late until the next one runs.
- One push per stop. `data/state.json` remembers it, and the next good poll clears it. If the poll has
  already pushed about its login, this says nothing.
- No new plays is not a problem. The poll still succeeds, so nothing here notices.
- It runs in the same daemon, so it cannot report the daemon being down or the Mac being off. After
  such a stop, `spotify-plays` reports any plays that were missed.
