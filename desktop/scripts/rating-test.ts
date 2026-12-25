// npm run test:rating - the source list's quality and speed ratings, the budget and the
// recommended order (src/shared/sourceRating.ts). The iOS copy is checked against the same cases by ios/ParityTests.
import assert from 'node:assert/strict'
import { budgetMbps, effectiveHeight, fitsConnection, parseSourceName, rateQuality, rateSpeed, recommendedOrder, type RankContext } from '../src/shared/sourceRating'

let passed = 0
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}
const quality = (name: string, mbps: number | null) => rateQuality(parseSourceName(name), mbps).level

console.log('Reading a label')
test('splits every part', () => {
  const f = parseSourceName('4K HDR · BluRay · HEVC · DDP · 12.4 GB · Multi-language')
  assert.deepEqual(f, { resolution: '4K HDR', height: 2160, hdr: true, release: 'BluRay', codec: 'HEVC', audio: 'DDP', size: '12.4 GB', multiLanguage: true })
})
test('copes with a bare label', () => {
  const f = parseSourceName('Unknown quality')
  assert.equal(f.height, 0)
  assert.equal(f.release, null)
  assert.equal(f.codec, null)
})

console.log('Quality')
test('a rich 1080p is 4, a starved one is 1', () => {
  assert.equal(quality('1080p · BluRay · H.264 · AAC · 8 GB', 9), 4)
  assert.equal(quality('1080p · WEB-DL · H.264 · AAC · 1 GB', 2), 1)
})
test('HEVC counts for more than H.264 at the same bitrate', () => {
  assert.equal(quality('1080p · WEB-DL · H.264', 5), 3)   // 5 / 8 = 0.63
  assert.equal(quality('1080p · WEB-DL · HEVC', 4.4), 3)  // 4.4 * 1.4 = 6.2 → 0.77
  assert.equal(quality('1080p · WEB-DL · H.264', 4.4), 2) // 4.4 / 8 = 0.55, under 0.6
})
test('480p and 720p have a ceiling', () => {
  assert.equal(quality('480p · BluRay · H.264', 30), 2)
  assert.equal(quality('720p · BluRay · H.264', 30), 3)
})
test('HDTV and DVDRip stop at 2', () => {
  assert.equal(quality('1080p · HDTV · H.264', 12), 2)
  assert.equal(quality('1080p · DVDRip · H.264', 12), 2)
})
test('no bitrate: rated from the resolution, marked as a guess', () => {
  const r = rateQuality(parseSourceName('1080p · WEB-DL · H.264'), null)
  assert.equal(r.level, 3)
  assert.equal(r.estimated, true)
  assert.equal(quality('480p · WEB-DL', undefined), 2)
})
test('4K needs a lot of bitrate to rate well', () => {
  assert.equal(quality('4K · BluRay · HEVC', 20), 4)  // 28 / 25
  assert.equal(quality('4K · WEB-DL · HEVC', 8), 2)   // 11.2 / 25 = 0.45
})

console.log('Speed')
test('on Wi-Fi: very fast up to 5, fast up to 10, regular up to 30, heavy above', () => {
  assert.equal(rateSpeed(1), 4)
  assert.equal(rateSpeed(5), 4)
  assert.equal(rateSpeed(5.01), 3)
  assert.equal(rateSpeed(10), 3)
  assert.equal(rateSpeed(10.01), 2)
  assert.equal(rateSpeed(20), 2)
  assert.equal(rateSpeed(30), 2)
  assert.equal(rateSpeed(30.01), 1)
  assert.equal(rateSpeed(10, 'wifi'), 3)
})
test('on mobile data: very fast up to 1.5, fast up to 3, regular up to 10, heavy above', () => {
  assert.equal(rateSpeed(1.5, 'cellular'), 4)
  assert.equal(rateSpeed(1.51, 'cellular'), 3)
  assert.equal(rateSpeed(3, 'cellular'), 3)
  assert.equal(rateSpeed(3.01, 'cellular'), 2)
  assert.equal(rateSpeed(10, 'cellular'), 2)
  assert.equal(rateSpeed(10.01, 'cellular'), 1)
})
test('Low Data Mode is judged like mobile data', () => {
  for (const mbps of [1, 1.5, 2, 3, 6, 10, 12]) assert.equal(rateSpeed(mbps, 'lowdata'), rateSpeed(mbps, 'cellular'))
})
test('the same file is lighter on Wi-Fi than on mobile data', () => {
  assert.equal(rateSpeed(4, 'wifi'), 4)
  assert.equal(rateSpeed(4, 'cellular'), 2)
})
test('no bitrate, no speed rating', () => {
  assert.equal(rateSpeed(null), null)
  assert.equal(rateSpeed(0, 'cellular'), null)
  assert.equal(rateSpeed(undefined), null)
})
console.log('Budget')
test('about 10 Mbps on Wi-Fi, 2 on mobile data and Low Data Mode', () => {
  assert.equal(budgetMbps('wifi'), 10)
  assert.equal(budgetMbps('cellular'), 2)
  assert.equal(budgetMbps('lowdata'), 2)
})
test('a file fits when it is at or under the budget', () => {
  assert.equal(fitsConnection(10, 'wifi'), true)
  assert.equal(fitsConnection(10.1, 'wifi'), false)
  assert.equal(fitsConnection(2, 'cellular'), true)
  assert.equal(fitsConnection(2.1, 'cellular'), false)
  assert.equal(fitsConnection(2.1, 'lowdata'), false)
})
test('a file of unknown bitrate is given the benefit of the doubt', () => {
  assert.equal(fitsConnection(null, 'cellular'), true)
  assert.equal(fitsConnection(0, 'wifi'), true)
})
console.log('Recommended order')
const wifi: RankContext = { network: 'wifi', hdrDisplay: true }
const mobile: RankContext = { network: 'cellular', hdrDisplay: true }
const files = [
  { name: '4K · BluRay · HEVC · 20 GB', mbps: 24 },
  { name: '1080p · BluRay · H.264 · 8 GB', mbps: 9 },
  { name: '1080p · WEB-DL · HEVC · 2 GB', mbps: 3.5 },
  { name: '720p · WEB-DL · H.264 · 1 GB', mbps: 2 },
  { name: '1080p · WEB-DL · H.264 · 4 GB', mbps: 5, capped: true }
]
test('on Wi-Fi the best picture within about 10 Mbps comes first; the 24 Mbps 4K is over the budget', () => {
  assert.deepEqual(recommendedOrder(files, wifi), [1, 2, 3, 0])
})
test('on mobile data only the 2 Mbps file is within the budget; the rest follow, lightest first', () => {
  assert.deepEqual(recommendedOrder(files, mobile), [3, 2, 1, 0])
})
test('capped files are never recommended', () => {
  assert.equal(recommendedOrder(files, wifi).includes(4), false)
  assert.equal(recommendedOrder(files, mobile).includes(4), false)
})
test('when nothing is within the budget the lightest file is first', () => {
  assert.deepEqual(recommendedOrder(files.slice(0, 3), mobile), [2, 1, 0])
})
test('a file that suits the player wins a tie', () => {
  const tied = [{ name: '1080p · WEB-DL · H.264', mbps: 5 }, { name: '1080p · WEB-DL · H.264', mbps: 5, preferred: true }]
  assert.deepEqual(recommendedOrder(tied, wifi), [1, 0])
})
test('a 4K within the budget beats a 1080p', () => {
  const list = [{ name: '1080p · BluRay · HEVC', mbps: 9 }, { name: '4K · BluRay · HEVC', mbps: 9.5 }]
  assert.deepEqual(recommendedOrder(list, wifi), [1, 0])
})
console.log('HDR and AV1')
test('HDR counts a step lower on a screen that cannot show it', () => {
  assert.equal(effectiveHeight(parseSourceName('4K HDR · BluRay · HEVC'), false), 1080)
  assert.equal(effectiveHeight(parseSourceName('4K HDR · BluRay · HEVC'), true), 2160)
  assert.equal(effectiveHeight(parseSourceName('1080p HDR · WEB-DL'), false), 720)
  assert.equal(effectiveHeight(parseSourceName('4K · BluRay'), false), 2160)
})
test('on a normal screen the plain 1080p beats a 4K HDR of the same standing', () => {
  const list = [{ name: '4K HDR · BluRay · HEVC · AAC', mbps: 9 }, { name: '1080p · BluRay · HEVC · AAC', mbps: 9 }]
  assert.deepEqual(recommendedOrder(list, { network: 'wifi', hdrDisplay: false }), [1, 0])
  assert.deepEqual(recommendedOrder(list, { network: 'wifi', hdrDisplay: true }), [0, 1])
})
test('a plain 4K still beats 1080p on a normal screen', () => {
  const list = [{ name: '1080p · BluRay · HEVC', mbps: 9 }, { name: '4K · BluRay · HEVC', mbps: 9.5 }]
  assert.deepEqual(recommendedOrder(list, { network: 'wifi', hdrDisplay: false }), [1, 0])
})
test('AV1 is the last choice', () => {
  const list = [{ name: '4K · WEB-DL · AV1', mbps: 8 }, { name: '720p · WEB-DL · H.264', mbps: 2 }]
  assert.deepEqual(recommendedOrder(list, wifi), [1, 0])
})
console.log('A real list')
const real = [
  { name: '1080p HDR · BluRay · HEVC · 1.63 GB', mbps: 2.1 },
  { name: '1080p · BluRay · HEVC · DDP · 1.76 GB', mbps: 2.2 },
  { name: '1080p · BluRay · HEVC · DDP · 3.2 GB', mbps: 4.0 },
  { name: '4K · BluRay · HEVC · AAC · 5.46 GB', mbps: 5.7 },
  { name: '1080p · WEB-DL · HEVC · AAC · 3.39 GB', mbps: 6.5 },
  { name: '4K HDR · BluRay · HEVC · DDP · 8.6 GB', mbps: 8.6 },
  { name: '4K · BluRay · H.264 · TRUEHD · 20 GB', mbps: 13, capped: true },
]
test('on Wi-Fi without HDR the plain 4K is the pick, not the smallest file', () => {
  assert.equal(recommendedOrder(real, { network: 'wifi', hdrDisplay: false })[0], 3)
})
test('on Wi-Fi with HDR the 4K HDR file is the pick', () => {
  assert.equal(recommendedOrder(real, wifi)[0], 5)
})
test('on mobile data nothing is under 2 Mbps, so the lightest file is the pick', () => {
  assert.deepEqual(recommendedOrder(real, mobile).slice(0, 3), [0, 1, 2])
})
console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)