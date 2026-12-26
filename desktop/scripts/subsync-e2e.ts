// npm run test:subsync-e2e - third-party subtitle timing on real speech (Blender's "Tears of Steel", 12 min,
// with its English subtitles), through the desktop pipeline: a fake Real-Debrid that counts every byte, the file
// cache, FFprobe, and sync.ts reading windows with the bundled FFmpeg.
//   - the subtitle moved and stretched the ways other releases are (offsets, NTSC and PAL speeds) comes back
//     to the file's timing, from its sound alone, and from its own subtitle track;
//   - a subtitle that doesn't belong to the file is left as it is;
//   - the windows are read once for every track, and no byte crosses the network twice, even after the whole
//     file is played.
// The first run downloads the film once (372 MB) to make the test file; later runs reuse it.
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
import { stopRemux } from '../src/main/media/remux'
import { parseCues, stopSyncExcept, SYNC_NOTE, SYNC_PENDING, SYNC_UNSURE, trackSync, type PlayView, type SyncSource } from '../src/main/subtitles/sync'
setMediaLogQuiet(!process.env.VELA_E2E_LOG)

const FILM = 'https://download.blender.org/demo/movies/ToS/tears_of_steel_720p.mov'
const SRT = 'https://download.blender.org/demo/movies/ToS/subtitles/TOS-en.srt'
const work = join(tmpdir(), 'vela-subsync-e2e')
mkdirSync(work, { recursive: true })
configureCache({ root: join(work, 'cache'), minFreeBytes: 0 })
const ffmpeg = () => ffmpegBin(ffmpegDir()!, 'ffmpeg')

async function media(): Promise<{ plain: string; withTrack: string; srt: string }> {
  const srt = join(work, 'tos.srt')
  if (!existsSync(srt)) writeFileSync(srt, await (await fetch(SRT)).text())
  const audio = join(work, 'tos-audio.m4a')
  if (!existsSync(audio)) {
    console.log('  downloading the film once for its sound (372 MB)…')
    execFileSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', FILM, '-vn', '-c:a', 'aac', '-b:a', '128k', audio])
  }
  const make = (name: string, track: boolean) => {
    const out = join(work, name)
    if (existsSync(out)) return out
    console.log(`  making ${name}…`)
    // A plain picture keeps the file small; at 2 Mbit/s a minute of it is about 15 MB, like a light 720p release.
    execFileSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-i', audio, ...(track ? ['-i', srt] : []),
      '-map', '0:v', '-map', '1:a', ...(track ? ['-map', '2:s', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng'] : []),
      '-shortest', '-c:v', 'libopenh264', '-b:v', '2M', '-g', '48', '-c:a', 'copy', out])
    return out
  }
  return { plain: make('tos.mkv', false), withTrack: make('tos-track.mkv', true), srt }
}

interface Upstream { url: string; server: Server; sent: [number, number][] }
async function upstream(file: string): Promise<Upstream> {
  const data = readFileSync(file)
  const u: Upstream = { url: '', server: null as unknown as Server, sent: [] }
  u.server = createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''))
    const start = m ? +m[1] : 0, end = m && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1
    res.writeHead(m ? 206 : 200, { 'Content-Length': end - start + 1, ...(m ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}) })
    u.sent.push([start, end])
    res.end(data.subarray(start, end + 1))
  })
  await new Promise<void>(r => u.server.listen(0, '127.0.0.1', () => r()))
  u.url = `http://127.0.0.1:${(u.server.address() as AddressInfo).port}/d/token/${file.split(/[\\/]/).pop()}`
  return u
}
function repeated(sent: [number, number][]) {
  const s = [...sent].sort((a, b) => a[0] - b[0])
  let dup = 0, reach = -1
  for (const [a, b] of s) { if (a <= reach) dup += Math.min(b, reach) - a + 1; reach = Math.max(reach, b) }
  return dup
}
const total = (sent: [number, number][]) => sent.reduce((n, [a, b]) => n + b - a + 1, 0)
const MB = (n: number) => (n / 1048576).toFixed(1) + ' MB'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const stamp = (t: number) => {
  const ms = Math.round(Math.max(0, t) * 1000)
  return `${String(Math.floor(ms / 3_600_000)).padStart(2, '0')}:${String(Math.floor(ms / 60_000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`
}
/** The SRT another release would have: s = scale · v + offset. */
function moved(srt: string, scale: number, offset: number): string {
  return parseCues(srt).map((c, i) => `${i + 1}\n${stamp(scale * c.start + offset)} --> ${stamp(scale * c.end + offset)}\n${c.text}\n`).join('\n')
}

/** Asks for the track the way the player does (every 3 s while it says it's incomplete) until it's final. */
/**
 * Asks for the track the way the player does, from `view`, until it has stopped listening and hasn't changed
 * for 3 s (the far windows may still improve a timing found from the first two). `seconds`: until the first
 * timing (or the end).
 */
async function settle(render: (raw: string, view: PlayView) => string, raw: string, view: PlayView, then?: PlayView): Promise<{ vtt: string; seconds: number }> {
  const began = Date.now()
  let last = '', since = Date.now(), first: number | null = null
  // `then`: where the viewer is from the second ask on (they watch on from `view`).
  for (let n = 0; ; n++) {
    const vtt = render(raw, n > 0 && then ? then : view)
    if (first === null && vtt.includes(`${SYNC_NOTE} `)) first = (Date.now() - began) / 1000
    if (vtt !== last) { last = vtt; since = Date.now() }
    if (!vtt.includes(SYNC_PENDING) && Date.now() - since > 3000) return { vtt, seconds: first ?? (Date.now() - began) / 1000 }
    assert.ok(Date.now() - began < 180_000, 'never finished')
    await sleep(250)
  }
}

/** How far each line lands from where the film has it (seconds): median and worst of the middle 90 %. */
function errors(vtt: string, original: string) {
  const got = parseCues(vtt), want = parseCues(original)
  assert.equal(got.length, want.length, 'lines lost')
  const e = got.map((c, i) => Math.abs(c.start - want[i].start)).sort((a, b) => a - b)
  return { median: e[e.length >> 1], p90: e[Math.floor(e.length * 0.9)] }
}

let passed = 0, failed = 0
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { failed++; console.log('  FAIL', name, '\n       ', (e as Error).message) }
}

async function main() {
  if (!ffmpegDir()) { console.log('FFmpeg is missing (npm run fetch:ffmpeg)'); process.exit(1) }
  const files = await media()
  const original = readFileSync(files.srt, 'utf8')

  const cases: [string, number, number][] = [
    ['already right', 1, 0],
    ['3 s late', 1, 3],
    ['20 s early (a shorter opening)', 1, -20],
    ['made for 23.976 fps (this file is 24)', 1001 / 1000, 1.5],
    ['PAL: made for 25 fps', 24 / 25, -2]
  ]

  for (const [label, file] of [['its sound', files.plain], ['its own subtitle track', files.withTrack]] as const) {
    console.log(`\nagainst ${label}`)
    const up = await upstream(file)
    const key = `hash|${file}`
    const cache = await openCached(up.url, key, 'tos.mkv')
    const plan = planPlayback(await probe(cache.url('probe')))
    const track = file === files.withTrack
    // What the remux runs would have collected of the file's own track after playing it through.
    const collected = track ? execFileSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:s:0', '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1']).toString('utf8') : null
    const source: SyncSource = { file: key, url: cache.url('sync'), plan, ...(collected ? { ownLines: () => ({ text: collected, covered: [[0, plan.duration]] as [number, number][] }) } : {}) }
    const via = track ? 'subtitles' : 'speech'
    const beforeSync = total(up.sent)

    if (!track) {
      await test('a slow connection: nothing the player hasn’t downloaded is read', async () => {
        const before = total(up.sent)
        const render = trackSync(source, 'slow')
        // 5 s buffered at 5:00: neither the two minutes from there nor the far ones are downloaded yet.
        let vtt = ''
        for (let i = 0; i < 20; i++) { vtt = render(original, { at: 300, ahead: 5, behind: 0 }); await sleep(250) }
        assert.ok(vtt.includes(SYNC_PENDING), 'should still be listening')
        assert.equal(total(up.sent), before, `read ${MB(total(up.sent) - before)}`)
        // Once the player has those two minutes, they're heard (and only they).
        const { vtt: done } = await settle(render, original, { at: 425, ahead: 5, behind: 125 })
        assert.ok(done.includes(`${SYNC_NOTE} `), 'no timing from the two minutes downloaded')
        const read = total(up.sent) - before
        console.log(`        read ${MB(read)} for two minutes (a minute of this file is about ${MB(statSync(file).size / plan.duration * 60)})`)
        assert.ok(read < statSync(file).size / plan.duration * 60 * 3.2, 'read more than the two minutes')
      })

      await test('a seek is checked again: nothing fits at 10:00, then the viewer goes back to 3:50', async () => {
        const late = moved(original, 1, 3)
        const render = trackSync(source, 'seek')
        // A slow connection (no far minutes), starting at 10:00 in the credits: the two minutes there have no lines.
        const first = await settle(render, late, { at: 600, ahead: 25, behind: 0 }, { at: 700, ahead: 25, behind: 100 })
        assert.ok(first.vtt.includes(SYNC_UNSURE), 'expected nothing to fit in the credits')
        // The viewer jumps back to 3:50, and once the player has those two minutes they're heard.
        render(late, { at: 230, ahead: 0, behind: 0 })
        const { vtt } = await settle(render, late, { at: 330, ahead: 25, behind: 100 })
        const note = vtt.split('\n').find(l => l.startsWith(`${SYNC_NOTE} `))
        const e = errors(vtt, original)
        console.log(`        at 10:00: nothing fits · after going back: ${note?.slice(15)} · lines off by ${e.median.toFixed(2)} s (median)`)
        assert.ok(note, 'not checked again after the seek')
        assert.ok(e.median < 0.25, 'lines too far off')
      })
    }

    for (const [name, scale, offset] of cases) {
      await test(name, async () => {
        const raw = moved(original, scale, offset)
        const { vtt, seconds } = await settle(trackSync(source, name), raw, { at: 0, ahead: 999, behind: 0 })
        const note = vtt.split('\n').find(l => l.startsWith(`${SYNC_NOTE} `))
        const e = errors(vtt, original)
        console.log(`        ${note?.slice(SYNC_NOTE.length + 1) ?? 'not moved'} · lines off by ${e.median.toFixed(2)} s (median), ${e.p90.toFixed(2)} s (90 %) · ${seconds.toFixed(1)} s`)
        if (scale === 1 && offset === 0 && !note) return // nothing to fix, nothing done
        assert.ok(note, 'no timing found')
        assert.ok(note.includes(`via=${via}`), `expected via=${via}`)
        assert.ok(e.median < 0.25 && e.p90 < 0.5, 'lines too far off')
      })
    }

    await test("a subtitle that isn't this film's is left alone", async () => {
      // The same lines played backwards: as busy as the real ones, at the wrong times.
      const cues = parseCues(original)
      const end = cues[cues.length - 1].end + 5
      const wrong = cues.map(c => ({ start: end - c.end, end: end - c.start, text: c.text })).reverse()
        .map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join('\n')
      const { vtt } = await settle(trackSync(source, 'wrong'), wrong, { at: 0, ahead: 999, behind: 0 })
      assert.ok(vtt.includes(SYNC_UNSURE), `was moved: ${vtt.split('\n').find(l => l.startsWith(SYNC_NOTE))}`)
    })

    await test('each byte crosses the network once, after every track and a full play', async () => {
      const afterSync = total(up.sent) - beforeSync
      // Lines playback already read cost nothing.
      if (track) assert.equal(afterSync, 0, `read ${MB(afterSync)} for timing with the file's own lines at hand`)
      // The player then reads the whole file through the cache.
      await (await fetch(cache.url('play'))).arrayBuffer()
      const size = statSync(file).size
      console.log(`        file ${MB(size)} · read for timing ${MB(afterSync)} · after playing ${MB(total(up.sent))} · twice ${MB(repeated(up.sent))}`)
      assert.equal(repeated(up.sent), 0, 'bytes fetched twice')
      assert.ok(total(up.sent) <= size)
    })

    up.server.close()
    stopSyncExcept()
    releaseCached()
  }

  stopRemux()
  stopCache()
  console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`)
  process.exit(failed ? 1 : 0)
}
main()
