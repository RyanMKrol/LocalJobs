# CLAUDE.md: src/workflows/spotify-plays/

Every hour, at 20 past, this workflow reads the last 50 tracks played on the owner's Spotify
account and adds the new ones to the `spotify_plays` table. Spotify serves only those 50, with no
play counts, so the table is the only history there is. `artist-genres` reads it.

| Stage | Inputs | Outputs |
|---|---|---|
| `spotify-plays-poll` | none | `result` (`spotify-poll`, inline: what was read and what was new) |

## The log

One row per play, keyed by `played_at` and `track_id`, through `src/db/store/spotify.ts`. A row holds
the track, its artists, the album with its artists and track count, the length, and where it was
played from (`context_type` and `context_uri`: an album, a playlist and so on), kept since 22 December
2026 and not used by anything yet. It is a table
and not a file under `data/out` because it cannot be rebuilt: "Clear output data" leaves it alone, and
nothing trims it.

Things to keep:

- **Each poll asks for the whole list, without Spotify's `after` cursor.** Tracks played offline are
  reported later with their original time. A cursor at the newest stored play would skip them. The
  key makes the overlap harmless, and it is one request either way.
- **Missed plays.** If the log is not empty and none of the plays read was already in it, some may
  have been missed since the newest stored one. The run logs a warning with the two times, shows them
  in its result, and sends a push (tried again every hour until it goes out). It takes more than 50
  tracks between two good polls, so it mostly follows an outage. Reading no new plays is not a gap.
- Spotify does not report podcasts here. Local files have no album id and are skipped.

## Albums

After storing the plays, the poll looks up each album in the log it has not seen before (up to 100 a
run, 20 to a request) and saves its type and whole track list, with each track's disc and track
number, in `spotify_albums`. Albums saved before positions were kept are looked up once more. `artist-genres`
needs both to tell a full listen. An album Spotify no longer has is saved with no type and no
tracks, so it is not asked for again. A failed lookup only logs a warning: the plays are already
stored, and the next hour tries again.

## The login

`SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` are in `.env`. `npm run spotify:auth` (from the main
checkout) opens the approval page in the browser and saves the login to `data/spotify-auth.json`,
which is gitignored and readable only by the owner. It is not in `.env` because Spotify can replace
the refresh token on any refresh, and the old one then stops working, so the client has to be able
to save the new one.

The redirect address, `http://127.0.0.1:4799/callback`, must match the Spotify app's settings
exactly. The only permission asked for is `user-read-recently-played`.

A login lasts 180 days from the day it was approved, whatever happens in between.

Until the first login, a run logs what is missing and succeeds, so the schedule can stay on. Once a
poll has worked, a missing login or missing app values fail the run.

## Pushes

The run-end push is off (it would be 24 a day). `poll.ts` keeps `data/status.json` and sends one push:

- at once when the login is refused or has gone missing, saying to run `npm run spotify:auth`
- when plays may have been missed
- when the login has two weeks left

Any other failure is only recorded there. The `spotify-watch` workflow reads the file and sends the
push if polling stays broken, or is not running at all, for about three hours.

## When something looks wrong

Every run ends with one line: how many plays were fetched, how many were new, how many were already in
the log, and the time of the newest. New plays are listed above it. The run page on the dashboard
(`/workflows/spotify-plays`) shows it, and the same lines are in `run_logs`.

Service: `spotify`. Client: `src/services/spotify-client.ts`, which waits out a short `Retry-After` and
fails the run on a long one or a used-up quota. The next hour picks up what was missed.
