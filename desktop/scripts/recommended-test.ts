// npm run test:recommended - the home screen's "Recommended for you" row (src/shared/recommended.ts).
import assert from 'node:assert/strict'
import {
  FALLBACK_WEIGHT, pickRecommended, seedsFrom, watchedKeys, watchedTitles, MAX_STRENGTH,
  type RecCandidate, type RecList, type WatchRecord, type WatchedTitle
} from '../src/shared/recommended'

let passed = 0
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}
const m = (id: number, popularity = 10): RecCandidate => ({ key: `movie:${id}`, type: 'movie', popularity })
const t = (id: number, popularity = 10): RecCandidate => ({ key: `tv:${id}`, type: 'tv', popularity })
const keys = (items: RecCandidate[]) => items.map(i => i.key)
const none = new Set<string>()

const MIN = 60
const rec = (id: string, minutes: number, at: number, duration = 120 * 60, completed = false): WatchRecord =>
  ({ id, position: minutes * 60, duration, completed, at })
const wt = (key: string, strength = 1, at = 0): WatchedTitle => ({ key, strength, at })
console.log('Seeds')
test('what was watched counts for more than favourites, most recent first', () => {
  const seeds = seedsFrom([wt('movie:1'), wt('tv:2')], ['movie:3', 'tv:4'])
  assert.deepEqual(seeds.map(s => s.key), ['movie:1', 'tv:2', 'movie:3', 'tv:4'])
  assert.ok(seeds[0].weight > seeds[1].weight && seeds[1].weight > seeds[2].weight)
})
test('a full watch counts twice a favourite, half a watch counts like one', () => {
  assert.equal(seedsFrom([wt('movie:1', 1)], [])[0].weight, 2)
  assert.equal(seedsFrom([wt('movie:1', 0.5)], [])[0].weight, 1)
  assert.equal(seedsFrom([], ['movie:1'])[0].weight, 1)
})
test('a title in both counts for both and so comes first', () => {
  const seeds = seedsFrom([wt('movie:1'), wt('tv:2')], ['tv:2'])
  assert.equal(seeds[0].key, 'tv:2')
  assert.ok(seeds[0].weight > seeds[1].weight)
})
test('only the heaviest few are used', () => {
  const watched = Array.from({ length: 20 }, (_, i) => wt(`movie:${i}`))
  assert.equal(seedsFrom(watched, []).length, 8)
  assert.equal(seedsFrom(watched, [], 3).length, 3)
})
test('no history, no seeds', () => assert.deepEqual(seedsFrom([], []), []))
console.log('Watched')
test('every title with real progress counts as watched, whatever the episode', () => {
  const records = [rec('movie:10', 90, 1), rec('tv:20:1:2', 30, 2), rec('tv:20:3:4', 30, 3), rec('junk', 90, 4), rec('tv', 90, 5), rec('person:5:1', 90, 6)]
  assert.deepEqual([...watchedKeys(records)].sort(), ['movie:10', 'tv:20'])
})
test('a click and a look (under a minute) is not watching', () => {
  assert.deepEqual(watchedTitles([rec('movie:1', 0.9, 1), rec('tv:2:1:1', 0, 2)]), [])
  assert.equal(watchedKeys([rec('movie:1', 0.9, 1)]).size, 0)
})
test('the first minutes count for little, 20 minutes for all', () => {
  const at = (minutes: number) => watchedTitles([rec('movie:1', minutes, 1)])[0]?.strength
  assert.equal(at(1), 1 / 20)
  assert.equal(at(5), 0.25)
  assert.equal(at(10), 0.5)
  assert.equal(at(20), 1)
  assert.equal(at(100), 1)
})
test('anime needs half as long: 10 minutes counts in full', () => {
  const records = [rec('tv:5:1:1', 10, 1, 24 * 60)]
  assert.equal(watchedTitles(records)[0].strength, 0.5)
  assert.equal(watchedTitles(records, new Set(['tv:5']))[0].strength, 1)
})
test('a finished film or episode counts in full, even a short one', () => {
  assert.equal(watchedTitles([rec('movie:1', 8, 1, 8 * 60, true)])[0].strength, 1)
})
test('episodes add up, to a limit', () => {
  const two = watchedTitles([rec('tv:1:1:1', 20, 1), rec('tv:1:1:2', 10, 2)])
  assert.equal(two[0].strength, 1.5)
  const many = watchedTitles(Array.from({ length: 8 }, (_, i) => rec(`tv:1:1:${i + 1}`, 40, i + 1)))
  assert.equal(many[0].strength, MAX_STRENGTH)
})
test('most recently watched first, whichever episode it was', () => {
  const list = watchedTitles([rec('movie:1', 90, 10), rec('tv:2:1:1', 30, 30), rec('tv:2:1:2', 30, 5), rec('movie:3', 90, 20)])
  assert.deepEqual(list.map(w => w.key), ['tv:2', 'movie:3', 'movie:1'])
})
test('playing something again adds nothing: an episode counts once', () => {
  const again = [rec('tv:1:1:1', 20, 1), rec('tv:1:1:1', 20, 2), rec('tv:1:1:1', 3, 3)]
  const list = watchedTitles(again)
  assert.equal(list[0].strength, 1)
  assert.equal(list[0].at, 1) // and a lighter second look doesn't move it up the list
})
console.log('The row')
test('a title in your history is never recommended', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [m(1), m(2), t(3), t(4)] }]
  assert.deepEqual(keys(pickRecommended(lists, new Set(['movie:1', 'tv:3']))), ['movie:2', 'tv:4'])
})
test('movies and shows alternate', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [m(1), m(2), m(3), t(4), t(5), t(6)] }]
  const types = pickRecommended(lists, none).map(i => i.type)
  assert.deepEqual(types, ['movie', 'tv', 'movie', 'tv', 'movie', 'tv'])
})
test('the kind with the best title goes first', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [t(1), m(2), t(3), m(4)] }]
  assert.equal(pickRecommended(lists, none)[0].key, 'tv:1')
})
test('when one kind runs out the other fills the row', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [m(1), m(2), m(3), m(4), t(5)] }]
  assert.deepEqual(keys(pickRecommended(lists, none)), ['movie:1', 'tv:5', 'movie:2', 'movie:3', 'movie:4'])
})
test('at most ten, and fewer when there are fewer', () => {
  const many: RecList<RecCandidate>[] = [{ weight: 2, items: [...Array.from({ length: 15 }, (_, i) => m(i)), ...Array.from({ length: 15 }, (_, i) => t(100 + i))] }]
  assert.equal(pickRecommended(many, none).length, 10)
  assert.equal(pickRecommended([{ weight: 2, items: [m(1), t(2)] }], none).length, 2)
  assert.equal(pickRecommended([], none).length, 0)
})
test('a title several seeds agree on comes before one a single seed likes more', () => {
  const lists: RecList<RecCandidate>[] = [
    { weight: 2, items: [m(1), m(9)] },
    { weight: 1.5, items: [m(2), m(9)] },
  ]
  // movie:9 is second in both lists, but it is in both.
  assert.equal(pickRecommended(lists, none)[0].key, 'movie:9')
})
test('a heavier seed outweighs a lighter one', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [m(1)] }, { weight: 0.5, items: [m(2)] }]
  assert.deepEqual(keys(pickRecommended(lists, none)), ['movie:1', 'movie:2'])
})
test('the same title twice in one list counts once', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 2, items: [m(1), m(1), m(2)] }]
  assert.deepEqual(keys(pickRecommended(lists, none)), ['movie:1', 'movie:2'])
})
test('trending only fills what the recommendations leave', () => {
  const lists: RecList<RecCandidate>[] = [
    { weight: 2, items: [m(1), t(2)] },
    { weight: FALLBACK_WEIGHT, items: [m(50), t(51), m(1), t(52), m(53), t(54), m(55), t(56), m(57), t(58), m(59)] },
  ]
  const picked = keys(pickRecommended(lists, none))
  assert.equal(picked.length, 10)
  assert.deepEqual(picked.slice(0, 2), ['movie:1', 'tv:2'])
})
test('ties are settled the same way every time (popularity, then key)', () => {
  const lists: RecList<RecCandidate>[] = [{ weight: 1, items: [m(1, 5)] }, { weight: 1, items: [m(2, 50)] }, { weight: 1, items: [m(3, 50)] }]
  assert.deepEqual(keys(pickRecommended(lists, none)), ['movie:2', 'movie:3', 'movie:1'])
})
test('with no history there is nothing to recommend (the caller hides the row)', () => {
  assert.equal(seedsFrom([], []).length, 0)
})

console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
