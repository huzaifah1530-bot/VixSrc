// npm run test:released - what counts as "out yet": movies, shows, seasons and episodes (src/shared/released.ts).
import assert from 'node:assert/strict'
import { airedEpisodes, airedEpisodesBy, airedSeasons, airedSeasonsBy, indexSchedule, isFutureDate, isOut, todayLocal } from '../src/shared/released'

let passed = 0
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}
const TODAY = '2026-06-15'

test('today is written the way TMDB writes dates, in the viewer\u2019s time zone', () => {
  assert.equal(todayLocal(new Date(2026, 0, 5, 23, 59)), '2026-01-05')
  assert.equal(todayLocal(new Date(2026, 11, 31, 0, 0)), '2026-12-31')
})
test('only a full date after today is in the future', () => {
  assert.equal(isFutureDate('2026-06-16', TODAY), true)
  assert.equal(isFutureDate('2026-06-15', TODAY), false)   // out today
  assert.equal(isFutureDate('2026-06-14', TODAY), false)
  assert.equal(isFutureDate('2027-01-01', TODAY), true)
  assert.equal(isFutureDate('', TODAY), false)
  assert.equal(isFutureDate(null, TODAY), false)
  assert.equal(isFutureDate(undefined, TODAY), false)
  assert.equal(isFutureDate('2027', TODAY), false)         // not a full date: not guessed at
})
test('movies and shows: a future release or first air date hides them', () => {
  assert.equal(isOut({ release_date: '2026-12-25' }, TODAY), false)
  assert.equal(isOut({ first_air_date: '2026-07-01' }, TODAY), false)
  assert.equal(isOut({ release_date: '2020-01-01' }, TODAY), true)
  assert.equal(isOut({ first_air_date: '2026-06-15' }, TODAY), true)
  assert.equal(isOut({}, TODAY), true)                      // no date: shown
  assert.equal(isOut({ release_date: '', first_air_date: '2020-01-01' }, TODAY), true)
})

const season = (n: number, count: number, air?: string | null) => ({ season_number: n, episode_count: count, air_date: air })
test('a season with a date still to come is hidden', () => {
  const out = airedSeasons([season(1, 10, '2024-01-01'), season(2, 8, '2026-09-01')], null, TODAY)
  assert.deepEqual(out.map(s => s.season_number), [1])
})
test('the season being broadcast only offers the episodes that have aired', () => {
  const out = airedSeasons([season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], { season_number: 2, episode_number: 6 }, TODAY)
  assert.deepEqual(out.map(s => [s.season_number, s.episode_count]), [[1, 10], [2, 6]])
})
test('seasons after the last aired one have not started, even with no date', () => {
  const out = airedSeasons([season(1, 10, '2024-01-01'), season(2, 10, null), season(3, 10, null)], { season_number: 2, episode_number: 10 }, TODAY)
  assert.deepEqual(out.map(s => s.season_number), [1, 2])
})
test('specials (season 0) are never cut, and never decide what has aired', () => {
  const out = airedSeasons([season(0, 3, null), season(1, 10, '2024-01-01')], { season_number: 0, episode_number: 1 }, TODAY)
  assert.deepEqual(out.map(s => [s.season_number, s.episode_count]), [[0, 3], [1, 10]])
})
test('a show with no "last aired" information keeps every season with a past or missing date', () => {
  const out = airedSeasons([season(1, 22, null), season(2, 22, '1999-01-01')], undefined, TODAY)
  assert.equal(out.length, 2)
})
test('the inputs are not changed', () => {
  const input = [season(1, 10, '2024-01-01')]
  airedSeasons(input, { season_number: 1, episode_number: 3 }, TODAY)
  assert.equal(input[0].episode_count, 10)
})
test('episodes: those with a future air date are hidden', () => {
  const eps = [{ n: 1, air_date: '2026-06-01' }, { n: 2, air_date: '2026-06-15' }, { n: 3, air_date: '2026-06-22' }, { n: 4, air_date: null }]
  assert.deepEqual(airedEpisodes(eps, TODAY).map(e => e.n), [1, 2, 4])
})
// ── TVmaze dates (a show that is open) ────────────────────────────────────────────────────────────────────────
// Dexter: Resurrection on 2026-12-25: TMDB dates E9 for Showtime's Sunday (12-27), Paramount+ released it Friday (12-25).
const DEXTER = '2026-12-25'
const tmdbDates = ['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20', '2026-12-27', '2027-01-03']
const tvmazeDates = ['2026-10-30', '2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27', '2026-12-04', '2026-12-11', '2026-12-18', '2026-12-25', '2027-01-01']
const dexterSeasons = [season(1, 10, '2025-07-13'), season(2, 10, '2026-11-01')]
const dexterLast = { season_number: 2, episode_number: 8 }   // TMDB's last_episode_to_air
const dexterSchedule = indexSchedule(tvmazeDates.map((airdate, i) => ({ season: 2, number: i + 1, airdate })))
const dexterEpisodes = tmdbDates.map((air_date, i) => ({ season_number: 2, episode_number: i + 1, air_date }))

test('indexSchedule: dates by season and episode, skipping anything that is not a full date', () => {
  const s = indexSchedule([{ season: 1, number: 1, airdate: '2026-01-01' }, { season: 1, number: 2, airdate: '' }, { season: 2, number: 1, airdate: '2026-02-01' }])!
  assert.equal(s.get(1)!.get(1), '2026-01-01')
  assert.equal(s.get(1)!.has(2), false)
  assert.equal(s.get(2)!.get(1), '2026-02-01')
  assert.equal(indexSchedule([]), null)
  assert.equal(indexSchedule(null), null)
})
test('TVmaze: a streaming-first episode is out on its release day, not TMDB\u2019s later broadcast date', () => {
  assert.deepEqual(airedEpisodes(dexterEpisodes, DEXTER).map(e => e.episode_number), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(airedEpisodesBy(dexterEpisodes, dexterSchedule, DEXTER).map(e => e.episode_number), [1, 2, 3, 4, 5, 6, 7, 8, 9])
})
test('TVmaze: the season count includes that episode, though TMDB\u2019s last aired is still E8', () => {
  const tmdbOnly = airedSeasons(dexterSeasons, dexterLast, DEXTER).map(s => [s.season_number, s.episode_count])
  assert.deepEqual(tmdbOnly, [[1, 10], [2, 8]])
  const out = airedSeasonsBy(dexterSeasons, dexterLast, dexterSchedule, DEXTER).map(s => [s.season_number, s.episode_count])
  assert.deepEqual(out, [[1, 10], [2, 9]])   // season 1 has no TVmaze dates here, so TMDB's rule keeps it whole
})
test('TVmaze: the day before, the episode is still hidden', () => {
  assert.deepEqual(airedEpisodesBy(dexterEpisodes, dexterSchedule, '2026-12-24').map(e => e.episode_number), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(airedSeasonsBy(dexterSeasons, dexterLast, dexterSchedule, '2026-12-24')[1].episode_count, 8)
})
test('TVmaze decides both ways: a date TMDB has as out is hidden when TVmaze has it later', () => {
  const late = indexSchedule([{ season: 2, number: 1, airdate: '2026-12-30' }])
  assert.deepEqual(airedEpisodesBy(dexterEpisodes, late, DEXTER).map(e => e.episode_number), [2, 3, 4, 5, 6, 7, 8])
})
test('TVmaze: an episode it has no date for follows TMDB', () => {
  const partial = indexSchedule([{ season: 2, number: 9, airdate: '2026-12-25' }])
  assert.deepEqual(airedEpisodesBy(dexterEpisodes, partial, DEXTER).map(e => e.episode_number), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(airedSeasonsBy(dexterSeasons, dexterLast, partial, DEXTER)[1].episode_count, 9)
  const first = indexSchedule([{ season: 2, number: 9, airdate: '2027-02-01' }])
  assert.equal(airedSeasonsBy(dexterSeasons, dexterLast, first, DEXTER)[1].episode_count, 8)
})
test('TVmaze: a season it dates entirely in the future is hidden, and a new season appears on its first day', () => {
  const s3 = [...dexterSeasons, season(3, 8, '2027-02-15')]   // TMDB's Sunday date for a Friday release
  const before = indexSchedule([{ season: 3, number: 1, airdate: '2027-02-13' }, { season: 3, number: 2, airdate: '2027-02-20' }])
  assert.deepEqual(airedSeasonsBy(s3, null, before, '2027-02-12').map(s => s.season_number), [1, 2])
  assert.deepEqual(airedSeasonsBy(s3, null, before, '2027-02-13').map(s => [s.season_number, s.episode_count]), [[1, 10], [2, 10], [3, 1]])
})
test('TVmaze: never more episodes than TMDB lists, specials untouched', () => {
  const many = indexSchedule(Array.from({ length: 12 }, (_, i) => ({ season: 1, number: i + 1, airdate: '2020-01-01' })))
  assert.equal(airedSeasonsBy([season(0, 3, null), season(1, 10, '2020-01-01')], null, many, TODAY)[1].episode_count, 10)
  assert.deepEqual(airedSeasonsBy([season(0, 3, null), season(1, 10, '2020-01-01')], null, many, TODAY)[0], season(0, 3, null))
})
test('no TVmaze data: exactly what TMDB alone gives', () => {
  assert.deepEqual(airedSeasonsBy(dexterSeasons, dexterLast, null, DEXTER), airedSeasons(dexterSeasons, dexterLast, DEXTER))
  assert.deepEqual(airedEpisodesBy(dexterEpisodes, undefined, DEXTER), airedEpisodes(dexterEpisodes, DEXTER))
})
console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
