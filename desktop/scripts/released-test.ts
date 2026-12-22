// npm run test:released - what counts as "out yet": movies, shows, seasons and episodes (src/shared/released.ts).
import assert from 'node:assert/strict'
import { airedEpisodes, airedSeasons, isFutureDate, isOut, todayLocal } from '../src/shared/released'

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

console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
