// npm run test:rating - the source list's quality and speed ratings, the connection estimate and the
// recommended order (src/shared/sourceRating.ts). The iOS copy is checked against the same cases by ios/ParityTests.
import assert from 'node:assert/strict'
import { budgetMbps, defaultMbps, effectiveHeight, fitsConnection, parseSourceName, rateQuality, rateSpeed, recommendedOrder, usableMbps, type RankContext } from '../src/shared/sourceRating'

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
test('thresholds', () => {
  assert.equal(rateSpeed(1), 4)
  assert.equal(rateSpeed(4), 4)
  assert.equal(rateSpeed(4.01), 3)
  assert.equal(rateSpeed(8), 3)
  assert.equal(rateSpeed(15), 2)
  assert.equal(rateSpeed(15.1), 1)
  assert.equal(rateSpeed(null), null)
  assert.equal(rateSpeed(0), null)
})

console.log('Connection')
test('10 Mbps on data fits files up to 4, on Wi-Fi up to 5.3', () => {
  assert.equal(usableMbps('cellular', 10), 6)
  assert.equal(usableMbps('wifi', 10), 8)
  assert.equal(fitsConnection(4, usableMbps('cellular', 10), 'cellular'), true)
  assert.equal(fitsConnection(4.1, usableMbps('cellular', 10), 'cellular'), false)
  assert.equal(fitsConnection(5.3, usableMbps('wifi', 10), 'wifi'), true)
  assert.equal(fitsConnection(5.4, usableMbps('wifi', 10), 'wifi'), false)
})
test('without a measurement the network type decides', () => {
  assert.equal(defaultMbps('wifi'), 50)
  assert.equal(usableMbps('wifi'), 40)
  assert.equal(usableMbps('cellular'), 6)
  assert.equal(usableMbps('lowdata'), 2.4)
})
test('through a tunnel less is assumed until it has been measured, and a measurement replaces the assumption', () => {
  assert.equal(defaultMbps('wifi', 'tunnel'), 20)
  assert.equal(defaultMbps('cellular', 'tunnel'), 10)
  assert.equal(usableMbps('wifi', null, 'tunnel'), 16)
  assert.equal(usableMbps('wifi', 100, 'tunnel'), 80)
})
test('mobile data never recommends a file that costs a lot of data, however fast it is', () => {
  const fast = usableMbps('cellular', 200)
  assert.equal(budgetMbps('cellular', fast), 6)
  assert.equal(fitsConnection(6, fast, 'cellular'), true)
  assert.equal(fitsConnection(6.1, fast, 'cellular'), false)
  assert.equal(budgetMbps('lowdata', usableMbps('lowdata', 200)), 3)
  assert.ok(budgetMbps('wifi', usableMbps('wifi', 200)) > 100)
})
test('a file of unknown bitrate is given the benefit of the doubt', () => {
  assert.equal(fitsConnection(null, 1, 'cellular'), true)
})

console.log('Recommended order')
const wifi: RankContext = { network: 'wifi', hdrDisplay: true }
const files = [
  { name: '4K · BluRay · HEVC · 20 GB', mbps: 24 },
  { name: '1080p · BluRay · H.264 · 8 GB', mbps: 9 },
  { name: '1080p · WEB-DL · HEVC · 2 GB', mbps: 3.5 },
  { name: '720p · WEB-DL · H.264 · 1 GB', mbps: 2 },
  { name: '1080p · WEB-DL · H.264 · 4 GB', mbps: 5, capped: true }
]
test('on mobile data the 4K is out of reach: the best 1080p within the budget comes first', () => {
  assert.deepEqual(recommendedOrder(files, usableMbps('cellular', 10), { network: 'cellular', hdrDisplay: true }), [2, 3, 1, 0])
})
test('on fast Wi-Fi 4K goes first even though 1080p looks as good', () => {
  assert.deepEqual(recommendedOrder(files, usableMbps('wifi', 100), wifi), [0, 1, 2, 3])
})
test('capped files are never recommended', () => {
  assert.equal(recommendedOrder(files, 1000, wifi).includes(4), false)
})
test('files over the budget follow, the lightest first', () => {
  assert.deepEqual(recommendedOrder(files, 1, wifi), [3, 2, 1, 0])
})
test('a file that suits the player wins a tie', () => {
  const tied = [{ name: '1080p · WEB-DL · H.264', mbps: 5 }, { name: '1080p · WEB-DL · H.264', mbps: 5, preferred: true }]
  assert.deepEqual(recommendedOrder(tied, 100, wifi), [1, 0])
})
test('on mobile data a huge file stays out even when the connection is very fast', () => {
  const order = recommendedOrder(files, usableMbps('cellular', 300), { network: 'cellular', hdrDisplay: true })
  // Only the 3.5 and 2 Mbps files are within the 6 Mbps data ceiling.
  assert.deepEqual(order.slice(0, 2), [2, 3])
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
  assert.deepEqual(recommendedOrder(list, 400, { network: 'wifi', hdrDisplay: false }), [1, 0])
  assert.deepEqual(recommendedOrder(list, 400, { network: 'wifi', hdrDisplay: true }), [0, 1])
})
test('a plain 4K still beats 1080p on a normal screen', () => {
  const list = [{ name: '1080p · BluRay · HEVC', mbps: 9 }, { name: '4K · BluRay · HEVC', mbps: 20 }]
  assert.deepEqual(recommendedOrder(list, 400, { network: 'wifi', hdrDisplay: false }), [1, 0])
})
test('AV1 is the last choice', () => {
  const list = [{ name: '4K · WEB-DL · AV1', mbps: 8 }, { name: '720p · WEB-DL · H.264', mbps: 2 }]
  assert.deepEqual(recommendedOrder(list, 400, wifi), [1, 0])
})

console.log('A real list (the one from the bug report)')
const real = [
  { name: '1080p HDR · BluRay · HEVC · 1.63 GB', mbps: 2.1 },
  { name: '1080p · BluRay · HEVC · DDP · 1.76 GB', mbps: 2.2 },
  { name: '1080p · BluRay · HEVC · DDP · 3.2 GB', mbps: 4.0 },
  { name: '4K · BluRay · HEVC · AAC · 5.46 GB', mbps: 5.7 },
  { name: '1080p · WEB-DL · HEVC · AAC · 3.39 GB', mbps: 6.5 },
  { name: '4K HDR · BluRay · HEVC · DDP · 8.6 GB', mbps: 8.6 },
  { name: '4K · BluRay · H.264 · TRUEHD · 20 GB', mbps: 13, capped: true },
]
test('on a measured fast Wi-Fi the best picture is recommended, not the smallest file', () => {
  const order = recommendedOrder(real, usableMbps('wifi', 60), { network: 'wifi', hdrDisplay: false })
  assert.equal(order[0], 3, 'the plain 4K')
  assert.notEqual(order[0], 0)
})
test('on a screen with HDR the 4K HDR file is the pick', () => {
  assert.equal(recommendedOrder(real, usableMbps('wifi', 60), { network: 'wifi', hdrDisplay: true })[0], 5)
})
test('on 10 Mbps mobile data the pick is the best file under 4 Mbps, not the lightest', () => {
  const order = recommendedOrder(real, usableMbps('cellular', 10), { network: 'cellular', hdrDisplay: true })
  assert.equal(order[0], 2)
})

console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
