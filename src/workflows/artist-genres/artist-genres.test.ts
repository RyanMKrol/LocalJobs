// The whole chain with the play log in the scratch database, and MusicBrainz, Claude and Anki all
// faked. Nothing here contacts any of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../core/types.js';
import { insertSpotifyPlays, type SpotifyPlay } from '../../db/store.js';
import { readJsonFile } from '../../engine/index.js';
import type { AnkiClient, AnkiNote } from '../../services/anki-client.js';
import type { runClaude } from '../../services/claude.js';
import { renderNote, unescapeHtml } from './card.js';
import { artistGenresConfig as cfg, noteType } from './config.js';
import type { Store } from './contracts.js';
import { artistsOf, countAlbums, whyNot } from './select.js';
import { findAlbums } from './stages/albums.js';
import { findNewArtists } from './stages/artists.js';
import { runCandidates } from './stages/candidates.js';
import { runDeliver } from './stages/deliver.js';
import { checkPick, runPick } from './stages/pick.js';
import type { Candidate, NewArtist, Pick } from './types.js';

const ctx: JobContext = { log() {}, progress() {}, selectedRoots: () => null, rootAllowed: () => true };
const NOW = new Date('2026-12-21T12:00:00Z');
const RULES = { minListens: 2, singleTrackRatio: 0.7 };
let minute = 0;
/** One play per entry of `tracks`, a minute apart. */
function album(name: string, totalTracks: number, tracks: number[], artists = [name], day = '2026-12-10'): SpotifyPlay[] {
  return tracks.map((t) => ({
    playedAt: new Date(Date.parse(`${day}T00:00:00Z`) + 60_000 * minute++).toISOString(),
    trackId: `${name}-${t}`, trackName: `${t}`, artists: [], albumId: `al-${name}`, albumName: `${name} LP`,
    albumArtists: artists.map((a) => ({ id: `id-${a}`, name: a })), albumTotalTracks: totalTracks, durationMs: 1,
  }));
}
const verdict = (plays: SpotifyPlay[]) => whyNot(countAlbums(plays)[0], RULES);
const candidate = (name: string, genres: string[]): Candidate => ({
  id: `id-${name}`, name, album: `${name} LP`, month: 'Dec 2026', mbid: 'm', matchedBy: 'spotify-link', genres: genres.map((g) => ({ name: g, count: 1 })),
});

test('an album counts at two full listens, not below', () => {
  assert.equal(verdict(album('A', 3, [1, 2, 3, 1, 2, 3])), null);
  assert.match(verdict(album('A', 3, [1, 2, 3, 1, 2]))!, /1\.7 listens/);
  assert.match(verdict(album('A', 0, [1, 2]))!, /no track count/);
});

test('one song on repeat is not an album, from 70% up', () => {
  assert.match(verdict(album('A', 5, [1, 1, 1, 1, 1, 1, 1, 2, 3, 4]))!, /70%/);
  assert.equal(verdict(album('A', 5, [1, 1, 1, 1, 1, 1, 2, 2, 3, 4])), null);
  assert.match(verdict(album('Single', 1, [1, 1, 1]))!, /100%/);
});

test('each artist appears once, with their most listened album; compilations are left out', () => {
  const albums = countAlbums([
    ...album('Low', 2, [1, 2, 1, 2], ['X']), ...album('High', 1, [1, 1, 1, 1], ['X', 'Y']), ...album('Hits', 1, [1, 1], ['Various Artists']),
  ]);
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
    ...album('Alpha', 2, [1, 2, 1, 2]), ...album('Beta', 2, [1, 2, 1, 2]), ...album('Old', 2, [1, 2, 1, 2], ['Old'], '2026-10-01'), ...album('Once', 4, [1, 2, 3, 4]),
  ]);
  const anki = new FakeAnki(['beta']);
  const albums = findAlbums(() => {}, NOW);
  assert.deepEqual(albums.map((a) => a.name).sort(), ['Alpha LP', 'Beta LP'], 'outside the window and listened once are left out');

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
