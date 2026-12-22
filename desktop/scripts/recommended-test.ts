// npm run test:recommended - the home screen's "Recommended for you" row (src/shared/recommended.ts).
import assert from 'node:assert/strict'
import { FALLBACK_WEIGHT, pickRecommended, seedsFrom, watchedKeys, type RecCandidate, type RecList } from '../src/shared/recommended'

let passed = 0
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}
const m = (id: number, popularity = 10): RecCandidate => ({ key: `movie:${id}`, type: 'movie', popularity })
const t = (id: number, popularity = 10): RecCandidate => ({ key: `tv:${id}`, type: 'tv', popularity })
const keys = (items: RecCandidate[]) => items.map(i => i.key)
const none = new Set<string>()

console.log('Seeds')
test('recently watched counts for more than favourites, newest first', () => {
  const seeds = seedsFrom(['movie:1', 'tv:2'], ['movie:3', 'tv:4'])
  assert.deepEqual(seeds.map(s => s.key), ['movie:1', 'tv:2', 'movie:3', 'tv:4'])
  assert.ok(seeds[0].weight > seeds[1].weight && seeds[1].weight > seeds[2].weight)
})
test('a title in both lists counts for both and so comes first', () => {
  const seeds = seedsFrom(['movie:1', 'tv:2'], ['tv:2'])
  assert.equal(seeds[0].key, 'tv:2')
  assert.ok(seeds[0].weight > seeds[1].weight)
})
test('only the heaviest few are used', () => {
  const recents = Array.from({ length: 20 }, (_, i) => `movie:${i}`)
  assert.equal(seedsFrom(recents, []).length, 8)
  assert.equal(seedsFrom(recents, [], 3).length, 3)
})
test('no history, no seeds', () => assert.deepEqual(seedsFrom([], []), []))

console.log('Watched')
test('every title with progress counts as watched, whatever the episode', () => {
  assert.deepEqual([...watchedKeys(['movie:10', 'tv:20:1:2', 'tv:20:3:4', 'junk', 'tv', 'person:5:1'])].sort(), ['movie:10', 'tv:20'])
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
