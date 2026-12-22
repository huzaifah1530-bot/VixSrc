// npm run test:rating - the source list's quality and speed ratings, the connection estimate and the
// recommended order (src/shared/sourceRating.ts). The iOS copy is checked against the same cases by ios/ParityTests.
import assert from 'node:assert/strict'
import { DEFAULT_MBPS, fitsConnection, parseSourceName, rateQuality, rateSpeed, recommendedOrder, usableMbps } from '../src/shared/sourceRating'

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
  assert.equal(fitsConnection(4, usableMbps('cellular', 10)), true)
  assert.equal(fitsConnection(4.1, usableMbps('cellular', 10)), false)
  assert.equal(fitsConnection(5.3, usableMbps('wifi', 10)), true)
  assert.equal(fitsConnection(5.4, usableMbps('wifi', 10)), false)
})
test('without a measurement the network type decides', () => {
  assert.equal(usableMbps('wifi'), DEFAULT_MBPS.wifi * 0.8)
  assert.equal(usableMbps('cellular'), 6)
  assert.equal(usableMbps('lowdata'), 2.4)
})
test('a file of unknown bitrate is given the benefit of the doubt', () => {
  assert.equal(fitsConnection(null, 1), true)
})

console.log('Recommended order')
const files = [
  { name: '4K · BluRay · HEVC · 20 GB', mbps: 24 },
  { name: '1080p · BluRay · H.264 · 8 GB', mbps: 9 },
  { name: '1080p · WEB-DL · HEVC · 2 GB', mbps: 3.5 },
  { name: '720p · WEB-DL · H.264 · 1 GB', mbps: 2 },
  { name: '1080p · WEB-DL · H.264 · 4 GB', mbps: 5, capped: true }
]
test('on mobile data the 4K is out of reach: the 1080p that fits comes first', () => {
  assert.deepEqual(recommendedOrder(files, usableMbps('cellular', 10)), [2, 3, 1, 0])
})
test('on fast Wi-Fi 4K goes first even though 1080p looks as good', () => {
  assert.deepEqual(recommendedOrder(files, usableMbps('wifi', 100)), [0, 1, 2, 3])
})
test('capped files are never recommended', () => {
  assert.equal(recommendedOrder(files, 1000).includes(4), false)
})
test('files that do not fit are listed nearest to fitting first', () => {
  assert.deepEqual(recommendedOrder(files, 1), [3, 2, 1, 0])
})
test('a file that suits the player wins a tie', () => {
  const tied = [
    { name: '1080p · WEB-DL · H.264', mbps: 5 },
    { name: '1080p · WEB-DL · H.264', mbps: 5, preferred: true }
  ]
  assert.deepEqual(recommendedOrder(tied, 100), [1, 0])
})

console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
