// The whole chain with the play log in the scratch database, and MusicBrainz, Claude and Anki all
// faked. Nothing here contacts any of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../core/types.js';
import { insertSpotifyPlays, type SpotifyAlbum, type SpotifyPlay } from '../../db/store.js';
import { readJsonFile } from '../../engine/index.js';
import type { AnkiClient, AnkiNote } from '../../services/anki-client.js';
import type { runClaude } from '../../services/claude.js';
import { renderNote, unescapeHtml } from './card.js';
import { artistGenresConfig as cfg, noteType } from './config.js';
import type { Store } from './contracts.js';
import { artistsOf, baseTitle, countAlbums, coverageLine, fullListens, whyNot } from './select.js';
import { findAlbums } from './stages/albums.js';
import { findNewArtists } from './stages/artists.js';
import { runCandidates } from './stages/candidates.js';
import { runDeliver } from './stages/deliver.js';
import { checkPick, runPick } from './stages/pick.js';
import type { Candidate, NewArtist, Pick } from './types.js';

const ctx: JobContext = { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
let minute = 0;
/** One play per entry of `tracks`, a minute apart. */
function album(name: string, totalTracks: number, tracks: number[], artists = [name], o: { day?: string; id?: string; title?: string } = {}): SpotifyPlay[] {
  return tracks.map((t) => ({
    playedAt: new Date(Date.parse(`${o.day ?? '2026-12-10'}T00:00:00Z`) + 60_000 * minute++).toISOString(),
    trackId: `${o.id ?? name}-${t}`, trackName: `Track ${t}`, artists: [], albumId: `al-${o.id ?? name}`, albumName: o.title ?? `${name} LP`,
    albumArtists: artists.map((a) => ({ id: `id-${a}`, name: a })), albumTotalTracks: totalTracks, durationMs: 1,
  }));
}
/** Every track from 1 to n, `times` times over. */
const through = (n: number, times: number) => Array.from({ length: times }, () => Array.from({ length: n }, (_, i) => i + 1)).flat();
const RULES = { minFullListens: 5, minSingleTracks: 4 };
const verdict = (plays: SpotifyPlay[], details = new Map<string, SpotifyAlbum>()) => whyNot(countAlbums(plays, 0.8, details)[0], RULES);
const details = (id: string, albumType: string, names: string[]): [string, SpotifyAlbum] =>
  [`al-${id}`, { id: `al-${id}`, name: id, albumType, totalTracks: names.length, artists: [], tracks: names.map((n, i) => ({ id: `${id}-x${i}`, name: n })) }];
const candidate = (name: string, genres: string[]): Candidate => ({
  id: `id-${name}`, name, album: `${name} LP`, month: 'Dec 2026', mbid: 'm', matchedBy: 'spotify-link', genres: genres.map((g) => ({ name: g, count: 1 })),
});

test('a full listen is the play count 80% of the tracks reach', () => {
  assert.equal(fullListens([5, 5, 5, 5, 5, 5, 5, 5, 4, 0], 10, 0.8), 5, 'two short tracks are allowed');
  assert.equal(fullListens([5, 5, 5, 5, 5, 5, 5, 4, 4, 4], 10, 0.8), 4, 'a third is not');
  assert.equal(fullListens([40, 1], 10, 0.8), 0, 'a song on repeat is not the album');
  assert.equal(fullListens([3, 3, 3], 3, 0.8), 3);
  assert.equal(fullListens([], 0, 0.8), 0);
});

test('an album counts at five full listens, not at four, nor for one song on repeat', () => {
  assert.equal(verdict(album('A', 10, through(10, 5))), null);
  assert.match(verdict(album('B', 10, through(10, 4)))!, /4 full listen\(s\), needs 5/);
  assert.equal(verdict(album('D', 10, [...through(8, 5), 9, 10])), null, 'eight tracks of ten, five times');
  assert.match(verdict(album('E', 10, Array(60).fill(1)))!, /0 full listen/);
  assert.match(verdict(album('F', 0, [1, 2]))!, /no track count/);
});

test('editions are one album, measured against the smallest, with tracks matched by name', () => {
  assert.equal(baseTitle('OK Computer (Collector\'s Edition)'), 'ok computer');
  assert.equal(baseTitle('Rumours - 2004 Remaster'), 'rumours');
  assert.equal(baseTitle('Help! [Remastered]'), 'help!');
  assert.equal(baseTitle('Songs (For Lovers)'), 'songs (for lovers)', 'only edition words are taken off');
  assert.equal(baseTitle('Live - at Leeds'), 'live - at leeds');
  const plays = [
    ...album('G', 10, through(10, 3), ['G'], { id: 'std', title: 'Gold' }),
    ...album('G', 14, through(14, 2), ['G'], { id: 'dlx', title: 'Gold (Deluxe Edition)' }),
  ];
  const [a, ...rest] = countAlbums(plays, 0.8);
  assert.equal(rest.length, 0);
  assert.deepEqual([a.editions, a.totalTracks, a.fullListens], [2, 10, 5], 'the deluxe bonus tracks do not hold it back');
  const other = countAlbums([...album('G', 10, through(10, 3), ['G'], { id: 'x', title: 'Gold' }), ...album('H', 10, through(10, 3), ['H'], { id: 'y', title: 'Gold' })], 0.8);
  assert.equal(other.length, 2, 'the same title by another artist is another album');
});

test('the real track list: unplayed tracks count as 0, bonus tracks are left out, and the type decides', () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `Track ${i + 1}`);
  // Spotify said 4 tracks on each play, but the album really has 10: playing 4 of them is not a listen.
  assert.match(verdict(album('K', 4, through(4, 5), ['K']), new Map([details('K', 'album', names(10))]))!, /0 full listen/);
  // The standard edition's tracks, played from the deluxe one, count; its bonus tracks are ignored.
  const plays = [...album('L', 12, through(12, 5), ['L'], { id: 'L2', title: 'L (Deluxe)' }), ...album('L', 10, [1], ['L'], { id: 'L1', title: 'L' })];
  const [a] = countAlbums(plays, 0.8, new Map([details('L1', 'album', names(10)), details('L2', 'album', names(12))]));
  assert.deepEqual([a.totalTracks, a.fullListens, a.trackListKnown], [10, 5, true]);
  assert.match(verdict(album('M', 10, through(10, 5)), new Map([details('M', 'compilation', names(10))]))!, /compilation/);
  assert.match(verdict(album('N', 3, through(3, 5)), new Map([details('N', 'single', names(3))]))!, /single of 3/);
  assert.equal(verdict(album('O', 5, through(5, 5)), new Map([details('O', 'single', names(5))])), null, 'an EP of five counts');
});

test('the dry run\'s progress line', () => {
  const [a] = countAlbums(album('P', 4, [1, 2, 3, 4, 1, 2, 3, 1]), 0.8);
  assert.equal(coverageLine(a, 5), 'tracks with 1+/2+/3+/4+/5+ plays: 4/3/1/0/0 of 4, track list not fetched yet');
});

test('each artist appears once, with their most listened album; compilations are left out', () => {
  const albums = countAlbums([
    ...album('Low', 2, [1, 2, 1, 2], ['X']), ...album('High', 1, [1, 1, 1, 1], ['X', 'Y']), ...album('Hits', 1, [1, 1], ['Various Artists']),
  ], 0.8);
  assert.deepEqual(artistsOf(albums).map((a) => [a.name, a.album, a.month]), [['X', 'High LP', 'Dec 2026'], ['Y', 'High LP', 'Dec 2026']]);
});

test('picks must be three different genres from the candidates; gaps may be filled but are marked', () => {
  const rich = candidate('A', ['soul', 'jazz', 'neo soul', 'funk']);
  assert.equal(checkPick(rich, ['Soul', 'Jazz', 'Neo-soul']).unverified, false);
  assert.throws(() => checkPick(rich, ['Soul', 'Jazz', 'Polka']), /not among/);
  assert.throws(() => checkPick(rich, ['Soul', 'soul', 'Jazz']), /twice/);
  assert.throws(() => checkPick(rich, ['Soul', 'Jazz']), /three genres/);
  assert.throws(() => checkPick(rich, undefined), /three genres/);
  assert.equal(checkPick(candidate('B', ['soul']), ['Soul', 'Jazz', 'Funk']).unverified, true);
  assert.throws(() => checkPick(candidate('B', ['soul']), ['Pop', 'Jazz', 'Funk']), /not among/);
  assert.equal(checkPick(candidate('C', []), ['Pop', 'Jazz', 'Funk']).unverified, true);
});

test('the card: fields, escaping, the flag tag, and one direction only', () => {
  const pick: Pick = { ...candidate('Simon & Garfunkel', []), album: 'Geography', picked: ['Soul', 'Jazz', 'R&B'], unverified: true };
  const note = renderNote(pick);
  assert.deepEqual(note.fields, { Artist: 'Simon &amp; Garfunkel', Genres: 'Soul · Jazz · R&amp;B', Source: 'Geography, Dec 2026' });
  assert.equal(unescapeHtml(note.fields.Artist), 'Simon & Garfunkel');
  assert.equal(note.deckName, 'Music::Genres');
  assert.deepEqual(note.tags, ['genres-unverified']);
  assert.deepEqual(renderNote({ ...pick, unverified: false }).tags, []);
  assert.ok(noteType.front.includes('{{Artist}}') && !noteType.front.includes('Genres'));
});

class FakeAnki implements AnkiClient {
  notes: AnkiNote[] = [];
  open = true;
  syncs = 0;
  reads = 0;
  constructor(public artists: string[] = []) {}
  private up() { if (!this.open) throw new Error('Anki did not answer: is it open?'); }
  async fieldValues() { this.up(); this.reads++; return [...this.artists, ...this.notes.map((n) => n.fields.Artist)]; }
  async ensure() { this.up(); }
  async add(n: AnkiNote) { this.up(); this.notes.push(n); return this.notes.length; }
  async sync() { this.up(); this.syncs++; }
}

test('end to end: one card per new artist, none for one in the deck, and nothing twice', async () => {
  insertSpotifyPlays([
    ...album('Alpha', 2, through(2, 5)), ...album('Beta', 2, through(2, 5), ['Beta'], { day: '2026-01-01' }), ...album('Four', 4, through(4, 4)),
  ]);
  const anki = new FakeAnki(['beta']);
  const albums = findAlbums(() => {});
  assert.deepEqual(albums.map((a) => a.name).sort(), ['Alpha LP', 'Beta LP'], 'old plays count; four full listens do not');

  let artists = await findNewArtists(ctx, albums, anki);
  assert.deepEqual(artists.map((a) => [a.name, a.inDeck]).sort(), [['Alpha', false], ['Beta', true]]);

  const looked: string[] = [];
  const lookup = async (a: { name: string }) => { looked.push(a.name); return { mbid: 'm', matchedBy: 'name' as const, genres: ['soul', 'jazz', 'funk'].map((name) => ({ name, count: 1 })) }; };
  await runCandidates(ctx, artists, lookup);
  assert.deepEqual(looked, ['Alpha']);
  const candidates = readJsonFile<Store<Candidate>>(cfg.candidatesFile, {});

  let asked = 0;
  const ask = (async () => { asked++; return { ok: true, rateLimited: false, text: '{"picks":[{"id":"id-Alpha","genres":["Soul","Jazz","Funk"]}]}' }; }) as typeof runClaude;
  await runPick(ctx, candidates, ask);
  const picks = readJsonFile<Store<Pick>>(cfg.picksFile, {});
  assert.deepEqual(picks['id-Alpha'].picked, ['Soul', 'Jazz', 'Funk']);
  assert.equal(picks['id-Alpha'].genres.length, 3, 'the candidates are kept');

  anki.open = false;
  await assert.rejects(runDeliver(ctx, artists, picks, anki), /is it open/);
  anki.open = true;
  const done = await runDeliver(ctx, artists, picks, anki);
  assert.deepEqual(done, { added: [{ artist: 'Alpha', genres: 'Soul · Jazz · Funk', source: 'Alpha LP, Dec 2026' }], alreadyInDeck: ['Beta'], synced: true });

  // Next week, with nothing new: no reads of Anki, no lookups, no questions, no cards.
  anki.open = false;
  artists = await findNewArtists(ctx, albums, anki);
  assert.deepEqual(artists, []);
  await runCandidates(ctx, artists, lookup);
  await runPick(ctx, candidates, ask);
  assert.deepEqual((await runDeliver(ctx, artists, picks, anki)).added, []);
  assert.deepEqual([looked.length, asked, anki.notes.length, anki.syncs], [1, 1, 1, 1]);
});

test('a card missing from the ledger but in the deck is recorded, not added again; a failed sync keeps the cards', async () => {
  const pick = (name: string): Pick => ({ ...candidate(name, []), picked: ['A', 'B', 'C'], unverified: true });
  const anki = new FakeAnki(['Gamma &amp; Co']);
  anki.sync = async () => { throw new Error('offline'); };
  const picks = { 'id-Gamma & Co': pick('Gamma & Co'), 'id-Delta': pick('Delta') };
  const r = await runDeliver(ctx, [] as NewArtist[], picks, anki);
  assert.deepEqual([r.added.map((c) => c.artist), r.alreadyInDeck, r.synced], [['Delta'], ['Gamma & Co'], false]);
});

test('a batch is one call, and a bad answer fails only its own artist', async () => {
  let asked = 0;
  const ask = (async () => {
    asked++;
    return { ok: true, rateLimited: false, text: '{"picks":[{"id":"id-E","genres":["Soul","Jazz","Funk"]},{"id":"id-F","genres":["Soul"]}]}' };
  }) as typeof runClaude;
  await assert.rejects(runPick(ctx, { 'id-E': candidate('E', []), 'id-F': candidate('F', []) }, ask), /1\/2 item/);
  assert.equal(asked, 1);
  const picks = readJsonFile<Store<Pick>>(cfg.picksFile, {});
  assert.ok(picks['id-E'] && !picks['id-F']);
});

test('a Claude usage limit stops politely', async () => {
  const ask = (async () => ({ ok: false, text: '', rateLimited: true })) as typeof runClaude;
  const tally = await runPick(ctx, { 'id-G': candidate('G', []) }, ask);
  assert.match(tally.stopped!, /usage or rate limit/);
});
