// npm run test:remux - plays real files through the desktop pipeline with the bundled FFmpeg, against a fake
// Real-Debrid / tunnel that counts every byte it sends:
//   - a file Chromium can't play (H.264 + AC-3 + English SRT): probe, keyframe index, remux runs and the subtitle
//     lines they collect, the way hls.js and the Captions menu ask for them;
//   - a file Chromium plays itself (H.264 + AAC + SRT): Chromium's read and the subtitle reads just ahead of it.
// In both, each byte of the file crosses the network once, every request has an end, and the captions arrive.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureCache, openCached, releaseCached, stopCache } from '../src/main/media/fileCache'
import { ffmpegBin, ffmpegDir, planPlayback, probe } from '../src/main/media/ffmpeg'
import { setMediaLogQuiet } from '../src/main/media/log'
import { closeRemux, embeddedSubtitles, openRemux, stopRemux } from '../src/main/media/remux'

setMediaLogQuiet(!process.env.VELA_E2E_LOG)
const SECONDS = 300
const work = join(tmpdir(), 'vela-remux-e2e')
mkdirSync(work, { recursive: true })
configureCache({ root: join(work, 'cache'), minFreeBytes: 0 })

function makeMedia(name: string, audio: string[]): string {
  const out = join(work, name)
  if (existsSync(out)) return out
  const srt = join(work, 'subs.srt')
  const stamp = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`
  writeFileSync(srt, Array.from({ length: SECONDS / 10 }, (_, i) => `${i + 1}\n${stamp(i * 10 + 1)} --> ${stamp(i * 10 + 4)}\nLine ${i + 1}\n`).join('\n'))
  console.log(`  making ${name}…`)
  execFileSync(ffmpegBin(ffmpegDir()!, 'ffmpeg'), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-i', srt,
    '-t', String(SECONDS), '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:v', 'libopenh264', '-b:v', '2M', '-g', '48', ...audio, '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', out
  ])
  return out
}

interface Upstream { url: string; server: Server; sent: [number, number][]; ranges: string[] }
async function upstream(file: string): Promise<Upstream> {
  const data = readFileSync(file)
  const u: Upstream = { url: '', server: null as unknown as Server, sent: [], ranges: [] }
  u.server = createServer((req, res) => {
    const range = String(req.headers.range ?? '')
    u.ranges.push(range)
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    const start = m ? +m[1] : 0, end = m && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1
    res.writeHead(m ? 206 : 200, { 'Content-Length': end - start + 1, ...(m ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}) })
    let at = start
    const pump = () => {
      while (at <= end) {
        const to = Math.min(end, at + 65535)
        const ok = res.write(data.subarray(at, to + 1))
        u.sent.push([at, to])
        at = to + 1
        if (!ok) { res.once('drain', pump); return }
      }
      res.end()
    }
    res.on('close', () => { at = end + 1 })
    pump()
  })
  await new Promise<void>(r => u.server.listen(0, '127.0.0.1', () => r()))
  u.url = `http://127.0.0.1:${(u.server.address() as AddressInfo).port}/m/token/${encodeURIComponent(file.split(/[\\/]/).pop()!)}`
  return u
}

function repeated(sent: [number, number][]) {
  const s = [...sent].sort((a, b) => a[0] - b[0])
  let dup = 0, reach = -1
  for (const [a, b] of s) {
    if (a <= reach) dup += Math.min(b, reach) - a + 1
    reach = Math.max(reach, b)
  }
  return dup
}
const total = (sent: [number, number][]) => sent.reduce((n, [a, b]) => n + b - a + 1, 0)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const MB = (n: number) => (n / 1048576).toFixed(1) + ' MB'

function checkBounded(u: Upstream) {
  for (const r of u.ranges) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(r)
    assert.ok(m, `open-ended request upstream: "${r}"`)
    assert.ok(+m![2] - +m![1] + 1 <= 16 * 1024 * 1024, `request over 16 MB: ${r}`)
  }
}

/** How big the requests upstream were: counts under 1 MB, 1–4 MB and over 4 MB. */
function sizes(u: Upstream) {
  const len = u.ranges.map(r => { const m = /^bytes=(\d+)-(\d+)$/.exec(r); return m ? +m[2] - +m[1] + 1 : 0 })
  const mb = 1048576
  return `${len.filter(n => n < mb).length} under 1 MB, ${len.filter(n => n >= mb && n <= 4 * mb).length} of 1–4 MB, ${len.filter(n => n > 4 * mb).length} over 4 MB`
}

function cueTexts(vtt: string) { return [...vtt.matchAll(/^Line (\d+)$/gm)].map(m => +m[1]) }

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).stack); process.exitCode = 1 }
  closeRemux()
  releaseCached()
}

async function main() {
  if (!ffmpegDir()) { console.log('FFmpeg is missing (npm run fetch:ffmpeg)'); process.exit(1) }
  const remuxed = makeMedia('remux.mkv', ['-c:a', 'ac3', '-b:a', '192k'])
  const direct = makeMedia('direct.mkv', ['-c:a', 'aac', '-b:a', '128k'])

  await test('a file that needs FFmpeg: each byte once, bounded requests, every segment and every caption', async () => {
    const size = statSync(remuxed).size
    const up = await upstream(remuxed)
    const key = 'hash|remux.mkv'
    const cache = await openCached(up.url, key, 'remux.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    assert.equal(plan.direct, false, 'AC-3 should need the converter')
    const subs = await embeddedSubtitles(key, cache.url('sub'), plan)
    assert.equal(subs.length, 1)
    assert.match(subs[0].label, /English/)
    const playlist = await openRemux(key, cache.url('remux'), plan)
    const m3u8 = await (await fetch(playlist)).text()
    const count = (m3u8.match(/\.ts$/gm) ?? []).length
    assert.ok(count > 40, `${count} segments`)
    const base = playlist.replace(/index\.m3u8$/, '')
    // hls.js: segments in order, retrying a 503.
    for (let n = 0; n < count; n++) {
      for (let tries = 0; ; tries++) {
        const r = await fetch(`${base}${n}.ts`)
        if (r.status === 200) { assert.ok((await r.arrayBuffer()).byteLength > 1000, `segment ${n} empty`); break }
        assert.equal(r.status, 503, `segment ${n}: HTTP ${r.status}`)
        assert.ok(tries < 5, `segment ${n} never came`)
        await sleep(1000)
      }
    }
    await sleep(1500)
    const vtt = await (await fetch(`${subs[0].url}?at=${SECONDS - 10}`)).text()
    const lines = cueTexts(vtt)
    assert.deepEqual([...new Set(lines)].sort((a, b) => a - b), Array.from({ length: SECONDS / 10 }, (_, i) => i + 1), `captions: ${lines.join(',')}`)
    assert.equal(lines.length, new Set(lines).size, 'a caption appears twice')
    checkBounded(up)
    console.log(`        file ${MB(size)}, fetched ${MB(total(up.sent))} in ${up.ranges.length} requests (${sizes(up)}), repeated ${MB(repeated(up.sent))}`)
    assert.equal(repeated(up.sent), 0, 'bytes fetched twice')
    assert.ok(total(up.sent) <= size, 'more than the file')
    up.server.close()
  })

  await test('playing the first 30 s fetches a bounded stretch ahead, and nothing more while paused', async () => {
    const size = statSync(remuxed).size
    const up = await upstream(remuxed)
    const key = 'hash|remux.mkv'
    const cache = await openCached(up.url, key, 'remux.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    const playlist = await openRemux(key, cache.url('remux'), plan)
    const m3u8 = await (await fetch(playlist)).text()
    const lengths = [...m3u8.matchAll(/#EXTINF:([\d.]+),/g)].map(m => +m[1])
    const base = playlist.replace(/index\.m3u8$/, '')
    // hls.js keeps 45 s buffered: at 30 s it has asked for everything up to 75 s.
    let start = 0
    for (let n = 0; n < lengths.length && start < 30 + 45; start += lengths[n], n++) {
      while ((await fetch(`${base}${n}.ts`).then(async r => { await r.arrayBuffer(); return r.status })) !== 200) await sleep(500)
    }
    await sleep(3000)
    const after = total(up.sent)
    // Requests reach 75 s; a run started ahead of the last of them (60 s) makes up to 90 s: about 225 s, plus cache read-ahead.
    const bound = size * (75 + 60 + 90) / SECONDS + 8 * 1048576
    console.log(`        fetched ${MB(after)} of ${MB(size)} with requests up to 75 s (bound ${MB(bound)})`)
    assert.ok(after <= bound, `fetched ${MB(after)}`)
    await sleep(4000)
    assert.equal(total(up.sent), after, 'kept downloading while nothing was asked for')
    up.server.close()
  })

  await test('seeking ahead and back: segments and captions for both places, no byte fetched twice', async () => {
    const up = await upstream(remuxed)
    const key = 'hash|remux.mkv'
    const cache = await openCached(up.url, key, 'remux.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    const subs = await embeddedSubtitles(key, cache.url('sub'), plan)
    const playlist = await openRemux(key, cache.url('remux'), plan)
    const m3u8 = await (await fetch(playlist)).text()
    const lengths = [...m3u8.matchAll(/#EXTINF:([\d.]+),/g)].map(m => +m[1])
    const base = playlist.replace(/index\.m3u8$/, '')
    const segmentAt = (t: number) => { let s = 0; for (let n = 0; n < lengths.length; n++) { if (s + lengths[n] > t) return n; s += lengths[n] } return lengths.length - 1 }
    for (const t of [0, 200, 210, 50, 60, 205]) {
      const n = segmentAt(t)
      while ((await fetch(`${base}${n}.ts`).then(async r => { await r.arrayBuffer(); return r.status })) !== 200) await sleep(500)
    }
    await sleep(2500)
    const lines = cueTexts(await (await fetch(`${subs[0].url}?at=60`)).text())
    for (const want of [1, 6, 21]) assert.ok(lines.includes(want), `caption "Line ${want}" missing: ${lines.join(',')}`)
    assert.equal(repeated(up.sent), 0, 'bytes fetched twice')
    up.server.close()
  })

  await test('opened again after its cache entry was made anew: new runs read the new address', async () => {
    const up = await upstream(remuxed)
    const key = 'hash|remux.mkv'
    const first = await openCached(up.url, key, 'remux.mkv')
    const plan = planPlayback(await probe(first.url('probe')))
    const playlist = await openRemux(key, first.url('remux'), plan)
    const base = playlist.replace(/index\.m3u8$/, '')
    while ((await fetch(`${base}0.ts`).then(async r => { await r.arrayBuffer(); return r.status })) !== 200) await sleep(500)
    // The cache entry goes (as when opening it failed once) and comes back with a new address.
    releaseCached()
    const second = await openCached(up.url.replace('/token/', '/token2/'), key, 'remux.mkv')
    assert.notEqual(second.url('remux'), first.url('remux'))
    const again = await openRemux(key, second.url('remux'), plan)
    assert.equal(again, playlist, 'the session (and its segments) should be kept')
    const far = 60
    let status = 0
    for (let tries = 0; tries < 10 && status !== 200; tries++) {
      status = await fetch(`${base}${far}.ts`).then(async r => { await r.arrayBuffer(); return r.status })
      if (status !== 200) await sleep(1000)
    }
    assert.equal(status, 200, 'a new run could not read the file')
    up.server.close()
  })

  await test('a file Chromium plays itself: its read and the captions just ahead share one download', async () => {
    const size = statSync(direct).size
    const up = await upstream(direct)
    const key = 'hash|direct.mkv'
    const cache = await openCached(up.url, key, 'direct.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    assert.equal(plan.direct, true, 'AAC in MKV plays directly')
    const subs = await embeddedSubtitles(key, cache.url('sub'), plan)
    // The viewer watches: every 3 s the Captions poll says where playback is (here 30 s of media per poll).
    // Chromium reads the file in step.
    const bytesPerSecond = size / SECONDS
    let seen: number[] = []
    for (let at = 0; at <= SECONDS; at += 30) {
      const r = await fetch(cache.url('play'), { headers: { Range: `bytes=${Math.floor(at * bytesPerSecond)}-${Math.min(size, Math.floor((at + 30) * bytesPerSecond)) - 1}` } })
      await r.arrayBuffer()
      seen = cueTexts(await (await fetch(`${subs[0].url}?at=${at}`)).text())
      await sleep(400)
    }
    // Paused at the end: nothing more is read, the lines read so far stay.
    const paused = cueTexts(await (await fetch(`${subs[0].url}?at=${SECONDS}&paused=1`)).text())
    assert.ok(paused.length >= seen.length)
    assert.ok(paused.includes(1) && paused.includes(SECONDS / 10 - 1), `captions: ${paused.join(',')}`)
    checkBounded(up)
    console.log(`        file ${MB(size)}, fetched ${MB(total(up.sent))} in ${up.ranges.length} requests, repeated ${MB(repeated(up.sent))}`)
    assert.equal(repeated(up.sent), 0, 'bytes fetched twice')
    assert.ok(total(up.sent) <= size)
    up.server.close()
  })

  await test('the old 18 s loop: captions asked for every 3 s through the whole file read it once at most', async () => {
    const size = statSync(direct).size
    const up = await upstream(direct)
    const key = 'hash|direct.mkv'
    const cache = await openCached(up.url, key, 'direct.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    const subs = await embeddedSubtitles(key, cache.url('sub'), plan)
    // Positions under an hour (where FFmpeg writes "MM:SS.mmm"), 3 s apart, faster than real time.
    for (let at = 0; at < SECONDS; at += 3) { await fetch(`${subs[0].url}?at=${at}`); await sleep(30) }
    await sleep(1500)
    assert.ok(total(up.sent) <= size, `fetched ${MB(total(up.sent))} of a ${MB(size)} file`)
    assert.equal(repeated(up.sent), 0)
    up.server.close()
  })

  stopRemux()
  stopCache()
  console.log(`${passed} passed`)
  process.exit(process.exitCode ?? 0)
}

main()
