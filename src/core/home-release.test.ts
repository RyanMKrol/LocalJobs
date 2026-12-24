// The home-release rule for films and TV seasons. Pure. Throws on failure.
import assert from 'node:assert/strict';
import { isFilmOutAtHome, isSeasonOutAtHome } from './home-release.js';

const NOW = new Date('2026-12-24T12:00:00Z');
const dated = (type: number, day: string) => ({
  release_dates: { results: [{ release_dates: [] }, { iso_3166_1: 'DE', release_dates: [{ type, release_date: `${day}T00:00:00.000Z` }] }] },
});
const offered = (kind: string) => ({ results: { CA: { [kind]: [{ provider_name: 'X' }] } } });

for (const type of [4, 5, 6]) assert.equal(isFilmOutAtHome(dated(type, '2026-12-24'), NOW), true, `type ${type} out today counts`);
for (const type of [1, 2, 3]) assert.equal(isFilmOutAtHome(dated(type, '2020-01-01'), NOW), false, `type ${type} is not a home release`);
assert.equal(isFilmOutAtHome(dated(4, '2026-12-29'), NOW), false, 'a future digital date does not count');
for (const kind of ['flatrate', 'free', 'ads', 'rent']) {
  assert.equal(isFilmOutAtHome({ 'watch/providers': offered(kind) }, NOW), true, `${kind} counts without a date`);
}
assert.equal(isFilmOutAtHome({ 'watch/providers': offered('buy') }, NOW), false, 'on sale alone may be a pre-order');
assert.equal(isFilmOutAtHome({}, NOW), false, 'no data is not out');

const undocumented = (release_date: string | null, status = 'Released') => ({ status, release_date });
assert.equal(isFilmOutAtHome(undocumented('1944-06-01'), NOW), true, 'an old film with no home data is assumed out');
assert.equal(isFilmOutAtHome(undocumented('2024-12-23'), NOW), true, 'just over two years');
assert.equal(isFilmOutAtHome(undocumented('2024-12-24'), NOW), false, 'exactly two years is not over two years');
assert.equal(isFilmOutAtHome(undocumented('2020-01-01', 'In Production'), NOW), false, 'an old date that slipped');
assert.equal(isFilmOutAtHome(undocumented(null), NOW), false, 'no date');
assert.equal(isFilmOutAtHome({ ...dated(4, '2027-02-01'), ...undocumented('2020-01-01') }, NOW), false, 'a home date still to come wins');
console.log('  ✓ a released film over two years old with no home data is assumed out');
console.log('  ✓ a film is out at home by a past digital, disc or TV date, or by streaming or renting');

for (const kind of ['flatrate', 'free', 'ads', 'rent', 'buy']) assert.equal(isSeasonOutAtHome(offered(kind)), true);
assert.equal(isSeasonOutAtHome({ results: {} }), false);
assert.equal(isSeasonOutAtHome({ results: { US: { flatrate: [] } } }), false);
console.log('  ✓ a season is out at home when any service in any country has it');
