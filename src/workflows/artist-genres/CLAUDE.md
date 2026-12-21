# CLAUDE.md: src/workflows/artist-genres/

Every Sunday at 08:00 this workflow finds the albums the owner really listened to in the last 30
days and adds one Anki card for each new artist, so that "what sort of music do you like?" gets
easier to answer. Front: the artist. Back: three genres, broad to specific, then a small line with
the album and month that brought the artist in.

Cards go straight into Anki with no review step. That was the owner's choice: a wrong genre is fixed
in Anki.

| Stage | Inputs | Outputs |
|---|---|---|
| `artist-genres-albums` | none (reads the `spotify_plays` table) | `albums` (`listened-albums`, `data/out/albums.json`) |
| `artist-genres-artists` | `albums` | `artists` (`new-artists`, `data/out/new-artists.json`) |
| `artist-genres-candidates` | `artists` | `candidates` (`genre-candidates`, `data/out/candidates.json`, cumulative) |
| `artist-genres-pick` | `candidates` | `picks` (`genre-picks`, `data/out/picks.json`, cumulative) |
| `artist-genres-deliver` | `artists`, `picks` | `cards` (`genre-cards`, inline) |

The ledger key in every stage is the Spotify artist id. A manual run can be limited to N artists.

## What counts as listening to an album

`select.ts`. Plays in the window divided by the album's track count must reach 2
(`ARTIST_GENRES_MIN_LISTENS`), and no single track may have 70% or more of the plays. The plays come
from `spotify-plays`, whose log began in December 2026, so nothing before that counts.

## Finding the genres

MusicBrainz only. Artists can share a name, so the artist is found through the link
MusicBrainz keeps to their Spotify page. The name search is a fallback, used only when exactly
one artist has the name: the wrong artist's genres are worse than none.

Claude then picks three from the candidates. `checkPick` rejects anything else. If MusicBrainz lists
fewer than three, Claude fills the gap and the card gets the tag `genres-unverified`, so those can be
found in Anki's browser.

## Invariants

- **Only the `Music::Genres` deck and the `Artist Genres` note type are ever written.** The same
  collection holds the owner's daily Japanese decks. `anki-client.ts` has no action that edits or
  deletes anything.
- **The note type has one template.** Genre to artist is not a sensible question.
- **An artist gets one card.** The ledger is checked first, then the deck itself, by name, so a reset
  ledger or a run killed between adding and recording cannot make a second card.
- **Anki being closed uses up nobody's attempts.** Anki is checked before the loop, the stage
  fails, and the next run delivers the same artists from the picks store. A week with no new artists
  does not need Anki at all.
- A failed sync does not fail the run. The cards are in Anki and go up with its next sync.
- Tests fake MusicBrainz, Claude and Anki. None may contact the real ones.

## Trying it without writing anything

`npm run artist-genres:dry-run` from the main checkout prints the albums and the cards it would make.
Add `-- --min-listens=1` while the log is still short. It calls MusicBrainz and Claude for real, and
writes to neither Anki nor the ledger.

Services: `musicbrainz`, `claude-cli`, `anki` (AnkiConnect on port 8765).
