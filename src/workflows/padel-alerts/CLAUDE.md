# CLAUDE.md: src/workflows/padel-alerts/

Emails the owner once per event when a watched activity at Stratford Padel Club has a free place.
Runs every five minutes, all day, at :01, :06, :11 and so on.

## Changing what is watched

Edit `WATCHED_ACTIVITIES` in `config.ts`. Use the exact activity name from the club's timetable
(capitals and stray spaces don't matter). The next check picks it up; no daemon restart needed.

## Setup (`.env`)

| Variable | What |
|---|---|
| `PADEL_ALERTS_GMAIL_USER` | The Gmail address that sends the alerts |
| `PADEL_ALERTS_GMAIL_APP_PASSWORD` | A Google app password for it (not the normal password) |
| `PADEL_ALERTS_TO` | Optional. Where alerts go; defaults to the sending address |

`setup.sh` asks for the password without showing it, saves it, sends a test email and restarts the
daemon. Run it again to change the password. This repo has no secrets vault (`vault-sync` is the
Second Brain copy, never put a secret there): `.env` is the only place for it.

## One stage: `padel-alerts-check`

| Stage | Inputs | Outputs |
|---|---|---|
| `padel-alerts-check` | none | `result` (`padel-check`, inline): every watched event and its outcome |

1. Reads the list of weeks, then each current week, from the public timetable (`club.ts`). No login.
   About eight small requests a check.
2. Keeps the watched activities and groups the courts of one session into one event.
3. Emails each event that is bookable, has a free place and has no ledger row (`email.ts`).
4. Writes the ledger row once the mail server has accepted the message.
5. Rewrites `data/status.json` (`status.ts`): last check, last good check, any problem, what it saw,
   recent emails, and good and bad attempts per day.

## Invariants worth protecting

- **One email per event, ever.** The ledger key is `date|start|activity`. An event that fills up and
  reopens after its email stays silent, by the owner's choice. To get an event again,
  delete its row.
- **Free is not the same as bookable.** The timetable shows empty places before they go on sale.
  Sale starts at 08:00 London time, 41 days before the date (`isBookable`).
- **Never sign in, book or submit anything.** Keep it light: five minutes or slower, one
  request at a time.
- **The run-end push stays off** (it would be 288 a day). `status.ts` sends one push after an hour of
  trouble, including a watched name missing from every week (renamed), and resets on recovery.
- **`data/status.json` has an outside reader.** A daily scheduled check outside this repo
  compares it with the club's website. Keep its field names stable, or change that check too.
- A duplicate is possible only if the process dies between the mail being accepted and the row being
  written.

## Testing

`stages/check.test.ts`: injected timetable, captured mail, and a local fake mail server. Never the
real site or a real email.
