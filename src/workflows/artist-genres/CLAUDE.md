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

- **A full listen is one run through the album in order** (`countAlbums`). The owner chose this on
  22 December 2026, so that a listen means the album, not its songs heard separately. Going through
  the log oldest first, a run is consecutive plays of the album's tracks whose positions (disc, then
  track) only go forward. Skipping tracks is fine. The run ends when:
  - a track earlier than the last one is played (shuffle gets no credit)
  - two tracks from outside the album are played in a row (`maxInterruptingPlays`). One on its own
    (a song queued mid-album) is allowed as often as it happens, and does not count
  - the pause between two plays is longer than four hours (`maxGapHours`)

  Playing the same track again straight away does not end it and counts once
  (`allowImmediateRepeat`). A track played for less than half its length (`minPlayedFraction`) was
  skipped: it does not count and does not end the run. Spotify logs a play when it ends, so after a
  play straight before it, the time since that play is how long it played. The first play after a
  pause cannot be measured and counts as played. The owner chose this on 22 December 2026. A run that covered 60% of the album's tracks (`minCoverage`) is a full
  listen. A playlist that plays an album's tracks in order counts the same, since only the track
  is known for certain.
- **The track list is the real one.** `spotify-plays` looks up each album in the log once and keeps
  its type and every track, with its disc and track number, in `spotify_albums`. An album whose
  list has not been looked up yet gets no full listens; the poll does it within the hour.
- **Editions are one album.** Plays of the same artist's album whose titles match once words like
  Deluxe, Expanded, Remastered or Anniversary are taken off (`baseTitle`) are merged. The album is
  measured against the smallest edition's tracks, matched by name. A bonus track in the middle of a
  run neither ends it nor counts towards it.
- **Live renditions are left out.** The owner chose this on 30 December 2026: playing the whole album
  and skipping its live extras is a full listen. Live tracks come off the album's track total, so the
  60% is measured on the rest, and playing one neither counts nor ends the run, like a bonus track.
  An album with at least half its tracks live (`liveAlbumShare`) is a live album, and all its tracks
  count. Spotify has no live flag, so `liveTrack` in `config.ts` goes by the name: "Live" straight
  after " - " or an opening bracket, followed by nothing, punctuation, a year or a word such as "at",
  "from" or "version". "Live Forever", "Alive" and "Rise (Live Your Life)" are not matched. A
  rendition labelled some other way ("Song (Acoustic Live)") is missed: add its form there.
- **What is an album.** Any release with four or more tracks (`minSingleTracks`): Spotify's type
  `album`, or a `single` (Spotify files EPs as singles). Nothing under four tracks counts, whatever
  its type, so a single song in a playlist never makes an album. Live tracks do count towards these four:
  an EP of three songs and two live extras is still a release of five. Compilations never count, which
  covers the greatest-hits releases Spotify files that way. A play from a playlist counts like any other: only the
  track matters.
- **All history counts.** The log began on 21 December 2026, and the owner chose not to import
  older listening.
- **What skip detection cannot see.** A track paused partway and then skipped looks fully played,
  and skipping ahead inside a track makes it look cut short. The owner is not worried about these.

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
how far each has got: full in-order listens out of five, and the most tracks any one run covered.
Then it prints the cards it would make. Add `-- --min-listens=1` to try the rest
of the chain with a lower bar. It calls MusicBrainz and Claude for real, and
writes to neither Anki nor the ledger.

Services: `musicbrainz`, `claude-cli`, `anki` (AnkiConnect on port 8765).
