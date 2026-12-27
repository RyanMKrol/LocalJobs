# CLAUDE.md: src/workflows/plex-collection-check/

Once a week (Mondays 09:30, `30 9 * * 1`) it looks for films in the Plex film library that belong
in one of the owner's collections and are not in it, and announces each one once.

The collections are hand-made lists, so Plex never adds a film to them by itself. When this was
written (27 December 2026) ten of the owner's 21 had fallen behind by 19 films.

This is not `missing-movies`. That one finds films he does **not** have. This one finds films he
has that are not filed.

## Stages

| Stage | Depends on | Inputs | Outputs |
|---|---|---|---|
| `plex-collections-list` | nothing | none | `library` (`plex-collection-library`, `library.json`) |
| `plex-collections-match` | `plex-collections-list` | `library` | `suggestions` (`plex-collection-suggestions`, `suggestions.json`) |
| `plex-collections-notify` | `plex-collections-match` | `suggestions` | `report` (`reports/collection-check.md`), `digest` (inline counts) |

All files are under `data/out/`.

## How a film is matched (`match.ts`)

The first reason that holds is the one given:

1. **Series.** At least two other films of its TMDB series are in the collection, and they are at
   least half of the ones owned. This works whatever the collection is called. Two, because a
   director's collection often holds one film of a series and should not pull in the others.
2. **Title.** It starts with the collection's name, on whole words and ignoring a leading "The".
   This catches films TMDB files on their own, such as Predator: Killer of Killers.
3. **A rule in `rules.ts`.** A studio, a director, a different title to look for, or films to leave
   out.

A new collection needs no rule if its films share a series or a name. Add one for a studio or a
director. Mark a collection chosen by taste `handPicked`, or it will be offered films for ever:
Christmas holds four Home Alone films, so a fifth would look like it belonged.

Checked against the real library on the day it was written: with the collections as they were that
morning it finds 15 of the 19 films. The four it misses are the three Alien films (only Aliens was
in the collection, and the series test needs two) and Nausicaä, which was made before Studio Ghibli
existed.

## Invariants worth protecting

- **It never changes Plex.** It only makes GET requests. Adding films is the owner's decision.
- **A short read fails, it is not compared.** No films, no collections, or fewer films in a
  collection than Plex says it holds would each make films look as if they were missing.
- **A failed TMDB lookup fails the stage.** Otherwise a film would be left out and nobody would know.
  A 404 is different: TMDB has dropped the film, so it is listed in the report and not compared by
  series or studio.
- **Same TMDB cache key as `franchise-gaps`** (`tmdb:/movie/<id>`). `missing-movies` runs at 09:00
  and `after` waits for it, so nearly every answer comes from the cache. Change one and change both.
- **Exact company ids, never names.** Studios are matched by TMDB company id.
- **A rule for a renamed collection is announced once.** Rules are keyed by the collection's title,
  so a rename in Plex would switch a rule off without anyone noticing.

## Ledger

Only `plex-collections-notify` has one, and it is a record of what has been announced:
`<collection ratingKey>::<TMDB id>`, plus `rule::<name>` for a rule with no collection. A film the
owner decides not to add is not mentioned again. It stays in the report. To drop it from there too,
add its TMDB id to the collection's `except` list. Deleting and remaking a collection gives it a new
ratingKey, so its open suggestions are announced once more.
