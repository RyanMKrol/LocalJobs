import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSuggestions, unmatchedRules, words } from './match.js';
import { COLLECTION_RULES } from './rules.js';
import type { Collection, Film, TmdbFilm } from './types.js';

let next = 1;
const film = (title: string, year: number, over: Partial<Film> = {}): Film => ({ ratingKey: `k${next}`, title, year, tmdbId: next++, directors: [], ...over });
const coll = (title: string, films: Film[]): Collection => ({ ratingKey: `c-${title}`, title, films: films.map((f) => f.ratingKey) });
/** TMDB as a list of [films, series id, company id]. */
const tmdbOf = (...groups: [Film[], number | null, number?][]): Map<number, TmdbFilm> => new Map(groups.flatMap(([films, series, company]) =>
  films.map((f): [number, TmdbFilm] => [f.tmdbId!, { belongs_to_collection: series ? { id: series, name: 'S' } : null, production_companies: company ? [{ id: company, name: 'C' }] : [] }])));
const found = (...a: Parameters<typeof findSuggestions>) => findSuggestions(...a).map((s) => `${s.collection} <- ${s.title}: ${s.reason}`);

test('a new film of a series joins the collection that holds the series, whatever it is called', () => {
  const lethal = [film('Mad Max', 1979), film('The Road Warrior', 1981), film('Mad Max: Fury Road', 2015)];
  const furiosa = film('Furiosa', 2024);
  assert.deepEqual(found({ films: [...lethal, furiosa], collections: [coll('Wasteland', lethal)] }, tmdbOf([[...lethal, furiosa], 1]), {}),
    ['Wasteland <- Furiosa: same series as Mad Max, The Road Warrior and 1 more']);
});

test('one film of a series in a collection does not pull in the rest', () => {
  const shining = film('The Shining', 1980), sleep = film('Doctor Sleep', 2019), other = film('Spartacus', 1960);
  assert.deepEqual(found({ films: [shining, sleep, other], collections: [coll('Kubrick', [shining, other])] }, tmdbOf([[shining, sleep], 1], [[other], null]), {}), []);
});

test('a collection holding under half of a series does not pull in the rest', () => {
  const films = [1, 2, 3, 4, 5, 6].map((n) => film(`Part ${n}`, 2000 + n));
  assert.deepEqual(found({ films, collections: [coll('Favourites', films.slice(0, 2))] }, tmdbOf([films, 1]), {}), []);
});

test('a title that starts with the collection name joins it, on whole words only', () => {
  const saw = film('Saw', 2004), spiral = film('Saw X', 2023), devil = film('I Saw the Devil', 2010), dust = film('Sawdust', 1999), matrix = film('Matrix Reloaded', 2003);
  assert.deepEqual(found({ films: [saw, spiral, devil, dust, matrix], collections: [coll('Saw', [saw]), coll('The Matrix', [])] }, new Map(), {}),
    ['Saw <- Saw X: its title starts with "Saw"', 'The Matrix <- Matrix Reloaded: its title starts with "The Matrix"']);
  assert.equal(words('Léon: The Professional'), 'leon the professional');
});

test('rules: a studio, a director, a title, and films that match but do not belong', () => {
  const hoppers = film('Hoppers', 2026), notOurs = film('Old Short', 1986), odyssey = film('The Odyssey', 2026, { directors: ['Christopher Nolan'] }), grogu = film('Star Wars: The Mandalorian and Grogu', 2026);
  assert.deepEqual(found(
    { films: [hoppers, notOurs, odyssey, grogu], collections: [coll('Pixar Animations', []), coll('Christopher Nolan', []), coll('Star Wars Universe', [])] },
    tmdbOf([[hoppers, notOurs], null, 3]),
    { 'Pixar Animations': { company: { id: 3, name: 'Pixar' }, except: [notOurs.tmdbId!] }, 'Christopher Nolan': { director: 'Christopher Nolan' }, 'Star Wars Universe': { titleStartsWith: 'Star Wars' } },
  ), ['Christopher Nolan <- The Odyssey: directed by Christopher Nolan', 'Pixar Animations <- Hoppers: made by Pixar', 'Star Wars Universe <- Star Wars: The Mandalorian and Grogu: its title starts with "Star Wars"']);
});

test('a hand-picked collection is never checked, even when a whole series sits in it', () => {
  const home = [film('Home Alone', 1990), film('Home Alone 2', 1992), film('Home Alone 3', 1997)];
  const lib = { films: home, collections: [coll('Christmas', home.slice(0, 2))] };
  assert.equal(found(lib, tmdbOf([home, 1]), {}).length, 1);
  assert.deepEqual(found(lib, tmdbOf([home, 1]), COLLECTION_RULES), []);
});

test('a film can belong in two collections, one in both is left alone, one with no TMDB id is not guessed at', () => {
  const a = film('Spider-Man: Homecoming', 2017), b = film('Spider-Man: Far from Home', 2019), c = film('Spider-Man: Brand New Day', 2026), blank = film('Spider-Man Fan Cut', 2020, { tmdbId: null });
  assert.deepEqual(found({ films: [a, b, c, blank], collections: [coll('Spider-Man', [a, b]), coll('Marvel', [a, b])] }, tmdbOf([[a, b, c], 1]), {}),
    ['Marvel <- Spider-Man: Brand New Day: same series as Spider-Man: Homecoming and Spider-Man: Far from Home', 'Spider-Man <- Spider-Man: Brand New Day: same series as Spider-Man: Homecoming and Spider-Man: Far from Home']);
});

test('a rule for a collection that is gone is reported', () => {
  assert.deepEqual(unmatchedRules({ collections: [coll('Saw', [])] }, { Saw: {}, Spiderman: {} }), ['Spiderman']);
});
