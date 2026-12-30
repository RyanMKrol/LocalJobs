// The whole chain with the play log in the scratch database, and MusicBrainz, Claude and Anki all
// faked. Nothing here contacts any of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobContext } from '../../core/types.js';
import { insertSpotifyPlays, saveSpotifyAlbums, type SpotifyAlbum, type SpotifyPlay } from '../../db/store.js';
import { readJsonFile } from '../../engine/index.js';
import type { AnkiClient, AnkiNote } from '../../services/anki-client.js';
import type { runClaude } from '../../services/claude.js';
import { renderNote, unescapeHtml } from './card.js';
import { artistGenresConfig as cfg, listenRules, noteType } from './config.js';
import type { Store } from './contracts.js';
import { artistsOf, baseTitle, countAlbums, isLiveTrack, progressLine, whyNot } from './select.js';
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
const R = { minCoverage: 0.6, maxGapMs: 4 * 3_600_000, maxInterruptingPlays: 1, allowImmediateRepeat: true, minPlayedFraction: 0.5,
  liveTrack: listenRules().liveTrack, liveAlbumShare: 0.5 };
const names = (n: number) => Array.from({ length: n }, (_, i) => `Track ${i + 1}`);
/** What the poll would have saved for album `id`: its type and tracks, in order. */
const details = (id: string, albumType: string, trackNames: string[], disc?: (i: number) => number): [string, SpotifyAlbum] =>
  [`al-${id}`, { id: `al-${id}`, name: id, albumType, totalTracks: trackNames.length, artists: [],
    tracks: trackNames.map((n, i) => ({ id: `${id}-x${i}`, name: n, disc: disc?.(i), number: i + 1 })) }];
const listen = (plays: SpotifyPlay[], d: [string, SpotifyAlbum][], rules = R) => countAlbums(plays, rules, new Map(d))[0];
const full = (plays: SpotifyPlay[], d: [string, SpotifyAlbum][], rules = R) => listen(plays, d, rules).fullListens;
const A10 = [details('A', 'album', names(10))];
const candidate = (name: string, genres: string[]): Candidate => ({
  id: `id-${name}`, name, album: `${name} LP`, month: 'Dec 2026', mbid: 'm', matchedBy: 'spotify-link', genres: genres.map((g) => ({ name: g, count: 1 })),
});

test('a full listen is one run in order over 60% of the tracks; skipping is fine', () => {
  assert.equal(full(album('A', 10, [1, 2, 3, 5, 6, 7]), A10), 1, 'six of ten, one skipped');
  assert.equal(full(album('A', 10, [1, 2, 4, 6, 8]), A10), 0, 'five of ten is not enough');
  assert.equal(full(album('A', 10, [3, 4, 5, 6, 7, 8]), A10), 1, 'it need not start at the first track');
  assert.deepEqual([listen(album('A', 10, through(10, 1)), A10).bestRun], [10]);
});

test('shuffle gets no credit, and going back to an earlier track ends the run', () => {
  assert.equal(full(album('A', 10, [3, 1, 7, 2, 9, 4, 8, 5, 10, 6]), A10), 0);
  const back = listen(album('A', 10, [1, 2, 3, 4, 2, 5, 6, 7, 8]), A10);
  assert.deepEqual([back.fullListens, back.bestRun], [0, 5], 'four, then five from the second play of track 2');
});

test('the same track again straight away counts once and the run goes on, unless that is switched off', () => {
  const plays = album('A', 10, [1, 2, 2, 3, 4, 5, 6]);
  assert.equal(full(plays, A10), 1);
  assert.equal(full(plays, A10, { ...R, allowImmediateRepeat: false }), 0);
});

test('a pause of more than four hours ends the run, a shorter one does not', () => {
  const first = album('A', 10, [1, 2, 3]);
  assert.equal(full([...first, ...album('A', 10, [4, 5, 6], ['A'], { day: '2026-12-11' })], A10), 0);
  assert.equal(full([...first, ...album('A', 10, [4, 5, 6])], A10), 1);
});

test('one queued song from elsewhere is allowed, as often as it happens; two in a row end the run', () => {
  const d = [...A10, details('Z', 'album', names(10))];
  const z = () => album('Z', 10, [1]);
  assert.equal(full([...album('A', 10, [1, 2, 3]), ...z(), ...album('A', 10, [4, 5, 6])], d), 1, 'one queued song');
  assert.equal(full([...album('A', 10, [1, 2, 3]), ...z(), ...z(), ...album('A', 10, [4, 5, 6])], d), 0, 'two in a row');
  const several = [...album('A', 10, [1, 2]), ...z(), ...album('A', 10, [3, 4]), ...z(), ...album('A', 10, [5]), ...z(), ...album('A', 10, [6])];
  const a = listen(several, d);
  assert.deepEqual([a.fullListens, a.bestRun], [1, 6], 'several single songs, none of them counted');
  assert.equal(full([...album('A', 10, [1, 2, 3]), ...z(), ...z(), ...album('A', 10, [4, 5, 6])], d, { ...R, maxInterruptingPlays: 2 }), 1);
});

test('a track played for under half its length does not count, and does not end the run', () => {
  // Plays are a minute apart, so a two-minute track logged a minute after the one before was half played... or less.
  const lengths = (plays: SpotifyPlay[], long: number[]) => plays.map((p, i) => ({ ...p, durationMs: long.includes(i) ? 180_000 : 60_000 }));
  const six = album('A', 10, [1, 2, 3, 4, 5, 6]);
  const a = listen(lengths(six, [2]), A10);
  assert.deepEqual([a.fullListens, a.bestRun], [0, 5], 'track 3 was skipped, so five of ten');
  const seven = listen(lengths(album('A', 10, [1, 2, 3, 4, 5, 6, 7]), [2]), A10);
  assert.deepEqual([seven.fullListens, seven.bestRun], [1, 6], 'the run went on past the skip');
  const first = listen(lengths(album('A', 10, [1, 2, 3, 4, 5, 6], ['A'], { day: '2026-12-12' }), [0]), A10);
  assert.equal(first.bestRun, 6, 'the first play after a pause cannot be measured, so it counts');
});

test('a two-disc album is ordered by disc, then track', () => {
  // Disc 2's tracks are listed first, as if Spotify had sent them out of order.
  const d: [string, SpotifyAlbum] = [`al-M`, { id: 'al-M', name: 'M', albumType: 'album', totalTracks: 6, artists: [], tracks: [
    { id: 'm4', name: 'Track 4', disc: 2, number: 1 }, { id: 'm5', name: 'Track 5', disc: 2, number: 2 }, { id: 'm6', name: 'Track 6', disc: 2, number: 3 },
    { id: 'm1', name: 'Track 1', disc: 1, number: 1 }, { id: 'm2', name: 'Track 2', disc: 1, number: 2 }, { id: 'm3', name: 'Track 3', disc: 1, number: 3 },
  ] }];
  assert.equal(full(album('M', 6, [1, 2, 3, 4, 5, 6]), [d]), 1);
  assert.equal(full(album('M', 6, [4, 5, 6, 1, 2, 3]), [d]), 0);
});

test('editions are one album, measured against the smallest; bonus tracks neither count nor end a run', () => {
  assert.equal(baseTitle('OK Computer (Collector\'s Edition)'), 'ok computer');
  assert.equal(baseTitle('Rumours - 2004 Remaster'), 'rumours');
  assert.equal(baseTitle('Help! [Remastered]'), 'help!');
  assert.equal(baseTitle('Songs (For Lovers)'), 'songs (for lovers)', 'only edition words are taken off');
  assert.equal(baseTitle('Live - at Leeds'), 'live - at leeds');
  const d = [details('G1', 'album', names(10)), details('G2', 'album', [...names(5), 'Bonus', ...names(10).slice(5)])];
  const deluxe = (tracks: number[]) => album('G', 11, tracks, ['G'], { id: 'G2', title: 'Gold (Deluxe Edition)' })
    .map((p) => ({ ...p, trackName: p.trackName === 'Track 99' ? 'Bonus' : p.trackName }));
  const g = listen([...album('G', 10, [1], ['G'], { id: 'G1', title: 'Gold' }), ...deluxe([1, 2, 3, 4, 5, 99, 6])], d);
  assert.deepEqual([g.editions, g.totalTracks, g.fullListens, g.bestRun], [2, 10, 1, 6]);
  const other = countAlbums([...album('G', 10, [1], ['G'], { id: 'x', title: 'Gold' }), ...album('H', 10, [1], ['H'], { id: 'y', title: 'Gold' })], R);
  assert.equal(other.length, 2, 'the same title by another artist is another album');
});

test('a live rendition is told from a song with "live" in its title', () => {
  const live = (name: string) => isLiveTrack(name, R.liveTrack);
  for (const name of ['Song - Live', 'Song (Live)', 'Song - Live at Wembley', 'Song [Live from the Garage]', 'Song - Live / Remastered',
    'Song (feat. Someone) [Live]', 'Song - Live 1975', 'Song (Live Version)', 'Song (Live, 2019)', 'Alive - Live', 'Song \u2013 live in Paris',
    'Song - Live - 2011 Remaster', 'Animals (Live from LPR)', 'Home Free - Live']) assert.equal(live(name), true, name);
  for (const name of ['Live Forever', 'Alive', 'Live and Let Die', 'I Live', 'Live', 'Live! from the Kitchen Table', 'Magic, Alive!', 'Song (Alive)',
    'Long Live (Deluxe Version)', 'Rise (Live Your Life)', 'Song - Live Forever', 'Live - at Leeds', 'Live-in Lover', 'Song (Lively Mix)',
    'All the Loved Ones (What Would We Do???)', 'Crooked Stick (feat. Alfred.)']) assert.equal(live(name), false, name);
});

/** Plays of these track names, in order. */
const named = (id: string, trackNames: string[]) => album(id, trackNames.length, trackNames.map((_, i) => i + 1)).map((p, i) => ({ ...p, trackName: trackNames[i] }));

test('an album with its live bonus tracks skipped is still a full listen', () => {
  const d = [details('L', 'album', [...names(10), ...names(6).map((n) => `${n} - Live`)])];
  const a = listen(named('L', names(6)), d);
  assert.deepEqual([a.fullListens, a.totalTracks, a.liveTracks], [1, 10, 6], 'six of the ten that are not live, not of sixteen');
  assert.equal(listen(named('L', names(5)), d).fullListens, 0, 'the 60% still applies');
  assert.equal(progressLine(a), '1 full listen(s) in order; best run 6 of 10 tracks (6 live left out); 6 play(s)');
});

test('a live track in the middle of a run neither counts nor ends it', () => {
  // The second live title loses its suffix to the edition words, so it must not pass for the studio track 1.
  const list = [...names(3), 'Track 9 - Live', 'Track 1 - Live / Remastered', ...names(10).slice(3)];
  const d = [details('L', 'album', list)];
  const a = listen(named('L', list.slice(0, 8)), d);
  assert.deepEqual([a.fullListens, a.bestRun, a.totalTracks], [1, 6, 10]);
  assert.equal(listen(named('L', list.slice(0, 7)), d).bestRun, 5, 'the two live ones add nothing');
});

test('an album at least half live is a live album, and all its tracks count', () => {
  const mostly = (live: number) => names(10).map((n, i) => (i < live ? `${n} (Live at Leeds)` : n));
  for (const live of [10, 5]) {
    const a = listen(named('L', mostly(live).slice(0, 6)), [details('L', 'album', mostly(live))]);
    assert.deepEqual([a.fullListens, a.bestRun, a.totalTracks, a.liveTracks], [1, 6, 10, 0], `${live} of ten live`);
  }
  assert.equal(listen(named('L', mostly(4).slice(0, 6)), [details('L', 'album', mostly(4))]).totalTracks, 6, 'four of ten is not a live album');
});

test('the four-track minimum looks at the release as sold, live tracks included', () => {
  const list = ['Track 1', 'Track 2', 'Track 3', 'Track 1 - Live', 'Track 2 - Live'];
  const five = Array.from({ length: 5 }, () => named('L', list.slice(0, 3))).flat();
  assert.equal(whyNot(listen(five, [details('L', 'single', list)]), RULES), null);
});

test('five full listens count, four do not; compilations, short singles and unknown track lists never do', () => {
  const verdict = (plays: SpotifyPlay[], d: [string, SpotifyAlbum][]) => whyNot(listen(plays, d), RULES);
  assert.equal(verdict(album('A', 10, through(10, 5)), A10), null);
  assert.match(verdict(album('A', 10, through(10, 4)), A10)!, /4 full listen\(s\), needs 5/);
  assert.match(verdict(album('C', 10, through(10, 5)), [details('C', 'compilation', names(10))])!, /compilation/);
  assert.match(verdict(album('S', 3, through(3, 5)), [details('S', 'single', names(3))])!, /release of 3/);
  assert.match(verdict(album('T', 3, through(3, 5)), [details('T', 'album', names(3))])!, /release of 3/, 'nor an album of three');
  assert.equal(verdict(album('E', 5, through(5, 5)), [details('E', 'single', names(5))]), null, 'an EP of five counts');
  assert.match(verdict(album('U', 10, through(10, 5)), [])!, /not been looked up/);
});

test('the progress line', () => {
  assert.equal(progressLine(listen(album('P', 10, [1, 2, 3, 1, 2]), [details('P', 'album', names(10))])), '0 full listen(s) in order; best run 3 of 10 tracks; 5 play(s)');
});

test('each artist appears once, with their most listened album; compilations are left out', () => {
  const albums = countAlbums([
    ...album('Low', 2, [1], ['X']), ...album('High', 1, [1], ['X', 'Y']), ...album('Hits', 1, [1, 1], ['Various Artists']),
  ], R, new Map([details('Low', 'album', names(2)), details('High', 'album', names(1)), details('Hits', 'album', names(1))]));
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
    ...album('Alpha', 4, through(4, 5)), ...album('Beta', 4, through(4, 5), ['Beta'], { day: '2026-01-01' }), ...album('Four', 4, through(4, 4)),
  ]);
  saveSpotifyAlbums(['Alpha', 'Beta', 'Four'].map((n) => details(n, 'album', names(4))[1]));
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
