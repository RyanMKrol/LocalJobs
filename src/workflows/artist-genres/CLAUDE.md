# CLAUDE.md: src/workflows/artist-genres/

Every Sunday at 08:00 this workflow finds the albums the owner has played start to finish five
times and adds one Anki card for each new artist, so that "what sort of music do you like?" gets
easier to answer. Front: the artist. Back: three genres, broad to specific, then a small line with
the album and month that brought the artist in.

Cards go straight into Anki with no review step. That was the owner's choice: a wrong genre is fixed
in Anki.

| Stage | Inputs | Outputs |
|---|---|---|
| `artist-genres-albums` | none (reads the `spotify_plays` and `spotify_albums` tables) | `albums` (`listened-albums`, `data/out/albums.json`) |
| `artist-genres-artists` | `albums` | `artists` (`new-artists`, `data/out/new-artists.json`) |
| `artist-genres-candidates` | `artists` | `candidates` (`genre-candidates`, `data/out/candidates.json`, cumulative) |
| `artist-genres-pick` | `candidates` | `picks` (`genre-picks`, `data/out/picks.json`, cumulative) |
| `artist-genres-deliver` | `artists`, `picks` | `cards` (`genre-cards`, inline) |

The ledger key in every stage is the Spotify artist id. A manual run can be limited to N artists.

## What counts as listening to an album

`select.ts`, plain code with no model involved. The owner set the rule in December 2026: an artist
gets a card once any one of their albums has been played start to finish five times
(`ARTIST_GENRES_MIN_FULL_LISTENS`). Plays of different albums do not add up.

- **A full listen** is the play count that 80% of the album's tracks have reached (`trackCoverage`):
  sort the tracks' play counts, highest first, and take the one at position ceil(0.8 × tracks).
  Unplayed tracks count as 0. A skipped track or two does not undo a listen, order and shuffle do
  not matter, and one song on repeat is not the album.
- **The track list is the real one.** `spotify-plays` looks up each album in the log once and keeps
  its type and every track in `spotify_albums`. Until that has happened for an album, its played
  tracks are counted against the track count on the plays, and the dry run says so.
- **Editions are one album.** Plays of the same artist's album whose titles match once words like
  Deluxe, Expanded, Remastered or Anniversary are taken off (`baseTitle`) are merged. The album is
  measured against the smallest edition's tracks, matched by name, so bonus tracks never hold it
  back and their plays are not counted.
- **What is an album.** Spotify's type `album`, or a `single` with four or more tracks (Spotify files
  EPs as singles). Compilations never count. A play from a playlist counts like any other: only the
  track matters.
- **All history counts.** The log began on 21 December 2026, and the owner chose not to import
  older listening.

The albums output holds only the albums that count, so a week with none writes the same empty list
as before. Every stage then does nothing, and the engine settles the run as `skipped` with the
reason "nothing to do", which sends no push.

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

`npm run artist-genres:dry-run` from the main checkout starts with the ten most listened albums and
how far each has got: full listens out of five, and how many tracks have reached one, two, three,
four and five plays. Then it prints the cards it would make. Add `-- --min-listens=1` to try the rest
of the chain with a lower bar. It calls MusicBrainz and Claude for real, and
writes to neither Anki nor the ledger.

Services: `musicbrainz`, `claude-cli`, `anki` (AnkiConnect on port 8765).
