// npm run test:electron - the whole Torrentio path inside Electron, against a fake Vela Tunnel that counts every
// byte it sends: list → resolve → cache → probe → remux (hls.js in Chromium) or direct play (Chromium <video>),
// embedded captions, the segment reader and matcher (recorded intros found again), a reload with a new link, and
// pausing. Nothing goes to Real-Debrid; third-party subtitle lookups may reach the internet.
import { app, BrowserWindow } from 'electron'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { configureCache, stopCache } from '../src/main/media/fileCache'
import { ffmpegBin, ffmpegDir } from '../src/main/media/ffmpeg'
import { setMediaLogDir } from '../src/main/media/log'
import { stopRemux } from '../src/main/media/remux'
import { existingService } from '../src/main/resumeCache/instance'
import { instantFile, noteFile } from '../src/main/resumeCache/files'
import { readFeatures } from '../src/main/segments/reader'
import { setTunnelConnection, torrentioRelease, torrentioResolve, torrentioStreams } from '../src/main/resolvers/torrentio'
import { AudioFingerprinter, PictureArea, SegmentScanner, audioCodesAtSpeeds, buildPrint, samplesFromFrames } from '../src/shared/segments'

const desktop = resolve(__dirname, '..')
const work = join(tmpdir(), 'vela-electron-e2e')
rmSync(join(work, 'user'), { recursive: true, force: true })
mkdirSync(work, { recursive: true })
app.setPath('userData', join(work, 'user'))
process.env.VELA_FFMPEG_DIR ??= join(desktop, 'resources', 'ffmpeg')
const SECONDS = 300

let failures = 0
const results: string[] = []
function check(ok: boolean, what: string, detail = '') {
  results.push(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
  console.log(results[results.length - 1])
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const MB = (n: number) => (n / 1048576).toFixed(1) + ' MB'

// ── Test media: H.264 with pink noise (so the sound fingerprints), English SRT. One needs FFmpeg (AC-3), one plays as it is (AAC).
function makeMedia(name: string, audio: string[], grain = false): string {
  const out = join(work, name)
  if (existsSync(out)) return out
  const srt = join(work, 'subs.srt')
  const stamp = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`
  writeFileSync(srt, Array.from({ length: SECONDS / 10 }, (_, i) => `${i + 1}\n${stamp(i * 10 + 1)} --> ${stamp(i * 10 + 4)}\nLine ${i + 1}\n`).join('\n'))
  console.log(`making ${name}…`)
  execFileSync(ffmpegBin(ffmpegDir()!, 'ffmpeg'), [
    '-hide_banner', '-loglevel', 'error', '-y',
    // A coarse rule-30 automaton scrolling: big blocks that never repeat (testsrc2 looks the same every few seconds).
    '-f', 'lavfi', '-i', 'cellauto=s=24x14:rule=30:rate=6:random_seed=5:scroll=1:full=1,scale=640:360:flags=neighbor,fps=24,' + (grain ? 'noise=alls=40:allf=t,' : '') + 'format=yuv420p', '-f', 'lavfi', '-i', 'anoisesrc=colour=pink:amplitude=0.4:seed=7:sample_rate=48000', '-i', srt,
    '-t', String(SECONDS), '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:v', 'libopenh264', '-b:v', '2M', '-g', '48', ...audio, '-ac', '2', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', '-f', 'matroska', out + '.part'
  ])
  // Only a finished file gets the real name: a run stopped halfway leaves nothing to reuse.
  renameSync(out + '.part', out)
  return out
}

// ── Fake Vela Tunnel ─────────────────────────────────────────────────
interface Served { sent: [number, number][]; ranges: string[]; purposes: string[] }
const files = new Map<string, { data: Buffer; served: Served }>()
let tokens = 0
let origin = ''
let tunnel: Server

function startTunnel(): Promise<void> {
  tunnel = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '')
    if (url === '/v1/hello') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ app: 'vela-tunnel', nickname: 'test', realDebrid: { connected: true, premium: true } })); return }
    if (/\/stream\/series\/tt0000001:1:1\.json$/.test(url)) {
      const streams = [...files.keys()].map((name, i) => ({
        name: 'Torrentio\n1080p',
        title: `Test.Show.S01E01.1080p.WEB.H264${name.startsWith('direct') ? '.AAC' : '.AC3'}-GRP\n💾 78 MB 👤 9`,
        url: `${origin}/resolve/realdebrid/pw/${String(i).repeat(40)}/null/0/${name}`,
        behaviorHints: { filename: name }
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ streams }))
      return
    }
    const resolveMatch = /^\/resolve\/realdebrid\/pw\/\w+\/null\/0\/(.+)$/.exec(url)
    if (resolveMatch) { res.writeHead(302, { Location: `${origin}/m/token${++tokens}/${resolveMatch[1]}` }).end(); return }
    const media = /^\/m\/token\d+\/(.+)$/.exec(url)
    const file = media && files.get(media[1])
    if (!file) { res.writeHead(404).end(); return }
    const { data } = file
    // token999 is the comparison read straight from the tunnel: not counted.
    const served: Served = url.startsWith('/m/token999/') ? { sent: [], ranges: [], purposes: [] } : file.served
    const range = String(req.headers.range ?? '')
    served.ranges.push(range)
    served.purposes.push(String(req.headers['x-vela-purpose'] ?? ''))
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    const start = m ? +m[1] : 0, end = m && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1, ...(m ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}) })
    let at = start
    const pump = () => {
      while (at <= end) {
        const to = Math.min(end, at + 65535)
        const ok = res.write(data.subarray(at, to + 1))
        served.sent.push([at, to])
        at = to + 1
        if (!ok) { res.once('drain', pump); return }
      }
      res.end()
    }
    res.on('close', () => { at = end + 1 })
    pump()
  })
  return new Promise(r => tunnel.listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${(tunnel.address() as AddressInfo).port}`; r() }))
}

function repeated(sent: [number, number][]) {
  const s = [...sent].sort((a, b) => a[0] - b[0])
  let dup = 0, reach = -1
  for (const [a, b] of s) { if (a <= reach) dup += Math.min(b, reach) - a + 1; reach = Math.max(reach, b) }
  return dup
}
const total = (sent: [number, number][]) => sent.reduce((n, [a, b]) => n + b - a + 1, 0)
const bounded = (s: Served) => s.ranges.every(r => /^bytes=\d+-\d+$/.test(r))

// ── Chromium ─────────────────────────────────────────────────────────
let win: BrowserWindow
const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true)

async function openPage() {
  const hlsPath = pathToFileURL(join(desktop, 'node_modules', 'hls.js', 'dist', 'hls.min.js')).href
  const page = join(work, 'page.html')
  writeFileSync(page, `<!doctype html><html><body><video id="v" muted playsinline style="width:320px"></video><script src="${hlsPath}"></script></body></html>`)
  win = new BrowserWindow({ show: false, width: 400, height: 300, webPreferences: { autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false } })
  await win.loadFile(page)
}

/** Plays `url` (HLS through hls.js like the player, or a file in <video>), returns how long the first picture took. */
async function play(url: string, hls: boolean): Promise<number> {
  return js<number>(`(async () => {
    const v = document.getElementById('v')
    if (window.h) { window.h.destroy(); window.h = null }
    v.removeAttribute('src'); v.load()
    const t0 = performance.now()
    if (${hls}) { const h = new Hls({ enableWorker: true, maxBufferLength: 45, startFragPrefetch: true }); window.h = h; h.loadSource(${JSON.stringify(url)}); h.attachMedia(v) }
    else v.src = ${JSON.stringify(url)}
    await Promise.race([v.play(), new Promise(r => setTimeout(r, 30000))])
    while (v.currentTime < 0.5) { await new Promise(r => setTimeout(r, 50)); if (performance.now() - t0 > 30000) return -1 }
    return Math.round(performance.now() - t0)
  })()`)
}

/** Seeks and returns how long it took to play again from there. */
async function seek(to: number): Promise<number> {
  return js<number>(`(async () => {
    const v = document.getElementById('v')
    const t0 = performance.now()
    v.currentTime = ${to}
    const seeked = await Promise.race([new Promise(r => v.addEventListener('seeked', () => r(true), { once: true })), new Promise(r => setTimeout(() => r(false), 30000))])
    if (!seeked) return -1
    const start = v.currentTime
    while (v.currentTime < start + 0.5) { await new Promise(r => setTimeout(r, 50)); if (performance.now() - t0 > 30000) return -1 }
    return Math.round(performance.now() - t0)
  })()`)
}
const position = () => js<number>(`document.getElementById('v').currentTime`)
/** What the player tells the resume cache every few seconds (the `resume:note` message): where it is and how far it has the video. */
async function noteToResumeCache(id: string) {
  const [t, e] = await js<[number, number]>(`(() => { const v = document.getElementById('v'); const b = v.buffered; return [v.currentTime, b.length ? b.end(b.length - 1) : v.currentTime] })()`)
  if (!noteFile(id, t, e, null)) existingService()?.note(id, t, e)
}
const setPaused = (p: boolean) => js<void>(`(async () => { const v = document.getElementById('v'); if (${p}) v.pause(); else await v.play() })()`)

// ── Segment matching, as the renderer's worker does it ──────────────
async function features(url: string, from: number, to: number) {
  const r = await readFeatures({ id: `seg:${from}`, url, from, to, audio: true, visual: true })
  return { r, frames: r.frames ? samplesFromFrames(r.frames, r.from, r.fps, new PictureArea()) : [], pcm: r.pcm ? new Int16Array(r.pcm.buffer, r.pcm.byteOffset, Math.floor(r.pcm.byteLength / 2)) : null }
}

/** What the auto-captions' hidden player does: a second, CORS-mode <video> whose sound goes into Web Audio.
 *  Returns the loudest sample heard; silence means the sound can't be read. */
async function captionAudio(url: string, hls: boolean): Promise<number> {
  return js<number>(`(async () => {
    const v = document.createElement('video'); v.crossOrigin = 'anonymous'; v.preload = 'auto'
    const ctx = new AudioContext(); const tap = ctx.createAnalyser(); const mute = ctx.createGain(); mute.gain.value = 0
    ctx.createMediaElementSource(v).connect(tap); tap.connect(mute).connect(ctx.destination)
    let h = null
    if (${hls}) { h = new Hls(); h.loadSource(${JSON.stringify(url)}); h.attachMedia(v) } else v.src = ${JSON.stringify(url)}
    await ctx.resume()
    await Promise.race([v.play(), new Promise(r => setTimeout(r, 15000))])
    const buf = new Float32Array(tap.fftSize); let peak = 0
    for (let i = 0; i < 100 && peak < 0.01; i++) { await new Promise(r => setTimeout(r, 100)); tap.getFloatTimeDomainData(buf); for (const x of buf) peak = Math.max(peak, Math.abs(x)) }
    v.pause(); if (h) h.destroy(); v.removeAttribute('src'); v.load(); await ctx.close()
    return peak
  })()`)
}

/** The segment reader through the cache against the same stretch read straight from the tunnel (the old way). */
async function sameAsDirect(url: string, tunnelUrl: string, label: string) {
  const a = await readFeatures({ id: 'cmp:a', url, from: 100, to: 110, audio: true, visual: true })
  const b = await readFeatures({ id: 'cmp:b', url: tunnelUrl, from: 100, to: 110, audio: true, visual: true })
  const same = (x: Uint8Array | null, y: Uint8Array | null) => !!x && !!y && Buffer.from(x).equals(Buffer.from(y))
  check(same(a.pcm, b.pcm) && same(a.frames, b.frames), `${label}: through the cache the segment reader gets exactly what the tunnel gives`)
}

async function matching(url: string, label: string) {
  // Record 60–80 s (what Show Settings → My Segments does), then scan 40–160 s like the player does.
  const rec = await features(url, 60, 80)
  check(!!rec.r.pcm && rec.r.pcm.byteLength > 20 * 8000 * 2 * 0.9, `${label}: the segment reader gives sound`, rec.r.pcm ? MB(rec.r.pcm.byteLength) : 'none')
  check(!!rec.r.frames && rec.r.frames.byteLength >= 20 * 4 * 3072 * 0.9, `${label}: the segment reader gives pictures`, rec.r.frames ? `${rec.r.frames.byteLength / 3072} frames` : 'none')
  const codes = rec.pcm ? new AudioFingerprinter(60).append(rec.pcm) : []
  const print = buildPrint(rec.frames, codes, 60, 80)
  for (const method of ['visual', 'audio'] as const) {
    const scanner = new SegmentScanner([{ id: 'intro', print, method, confidence: 0.5 }])
    let found: number | null = null
    for (const [from, to] of [[40, 160]] as const) {
      const f = await features(url, from, to)
      scanner.jump()
      const hit = scanner.feed(method === 'visual' ? f.frames : [], method === 'audio' && f.pcm ? audioCodesAtSpeeds(f.pcm, from) : [])
      if (hit.length) found = hit[0].start
    }
    check(found !== null && Math.abs(found - 60) < 1, `${label}: a recorded segment is found again by ${method === 'visual' ? 'picture' : 'sound'}`, found === null ? 'not found' : `at ${found.toFixed(2)} s`)
  }
}

async function main() {
  await app.whenReady()
  configureCache({ root: join(work, 'cache'), minFreeBytes: 0 })
  rmSync(join(work, 'logs'), { recursive: true, force: true })
  setMediaLogDir(join(work, 'logs'))
  for (const [name, audio] of [['converted.mkv', ['-c:a', 'ac3', '-b:a', '192k']], ['direct.mkv', ['-c:a', 'aac', '-b:a', '128k']]] as const) {
    files.set(name, { data: readFileSync(makeMedia(name, [...audio])), served: { sent: [], ranges: [], purposes: [] } })
  }
  await startTunnel()
  await setTunnelConnection(origin.replace('http://', ''), 'pw')
  const streams = await torrentioStreams('tt0000001', 1, 1)
  check(streams.length === 2, 'the tunnel lists both files', streams.map(s => s.name).join(' / '))
  await openPage()

  // ── A file that needs FFmpeg ───────────────────────────────────────
  const remuxSource = streams.find(s => /AC3/.test(s.name))!
  const remuxFile = files.get('converted.mkv')!
  let p = await torrentioResolve(remuxSource.id)
  check(p.format === 'hls' && p.url.startsWith('http://127.0.0.1:'), 'AC-3 plays through the local converter', p.url.slice(0, 60))
  check(p.subtitles.some(s => /English/.test(s.label) && s.url.startsWith('http://127.0.0.1:')), 'its English track is offered', p.subtitles.map(s => s.label).join(', '))
  const startMs = await play(p.url, true)
  check(startMs > 0 && startMs < 10000, 'hls.js starts playing', `${startMs} ms`)
  await sleep(4000)
  const seekMs = await seek(200)
  check(seekMs > 0 && seekMs < 10000, 'seeking far ahead plays again', `${seekMs} ms`)
  await sleep(3000)
  const sub = p.subtitles.find(s => /English/.test(s.label))!
  const vtt = await (await fetch(`${sub.url}?at=${Math.floor(await position())}`)).text()
  check(/Line 21\b/.test(vtt) && /Line 1\b/.test(vtt), 'captions at the start and where it seeked to', [...vtt.matchAll(/Line (\d+)/g)].map(m => m[1]).join(','))
  await sameAsDirect(p.url, `${origin}/m/token999/converted.mkv`, 'converted file')
  const converted = await captionAudio(p.url, true)
  check(converted > 0.01, 'converted file: the auto-caption player can read the sound', `peak ${converted.toFixed(2)}`)
  await matching(p.url, 'converted file')
  // Paused: the buffer fills, then nothing more is fetched.
  await setPaused(true)
  await sleep(8000)
  const pausedAt = total(remuxFile.served.sent)
  await sleep(6000)
  check(total(remuxFile.served.sent) === pausedAt, 'nothing is downloaded while paused', `${MB(total(remuxFile.served.sent) - pausedAt)} more`)
  // A reload: Torrentio hands out a new link to the same file.
  const before = total(remuxFile.served.sent)
  p = await torrentioResolve(remuxSource.id)
  await play(p.url, true)
  await seek(200)
  await sleep(2000)
  check(repeated(remuxFile.served.sent) === 0, 'after a reload, nothing already downloaded is downloaded again', `${MB(total(remuxFile.served.sent) - before)} new`)
  check(bounded(remuxFile.served), 'every request to the tunnel has an end', `${remuxFile.served.ranges.length} requests`)
  check(remuxFile.served.purposes.every(x => /^cache blocks=\d+-\d+ for=/.test(x)), 'every request says what it is for', [...new Set(remuxFile.served.purposes.map(x => x.replace(/blocks=\S+ /, '')))].join(' | '))
  console.log(`  converted file: ${MB(remuxFile.data.length)}, fetched ${MB(total(remuxFile.served.sent))}, repeated ${MB(repeated(remuxFile.served.sent))}`)

  // ── A file Chromium plays itself ───────────────────────────────────
  const directSource = streams.find(s => /AAC/.test(s.name))!
  const directFile = files.get('direct.mkv')!
  p = await torrentioResolve(directSource.id)
  check(/^(mkv|webm)$/.test(p.format) && /\/f\//.test(p.url), 'AAC plays as the original file, from the cache', p.url.slice(0, 60))
  const directStart = await play(p.url, false)
  check(directStart > 0 && directStart < 10000, 'Chromium starts playing it', `${directStart} ms`)
  await sleep(3000)
  const directSeek = await seek(200)
  check(directSeek > 0 && directSeek < 10000, 'seeking far ahead in Chromium plays again', `${directSeek} ms`)
  const directSub = p.subtitles.find(s => /English/.test(s.label))!
  const at = Math.floor(await position())
  await fetch(`${directSub.url}?at=${at}`)
  await sleep(2500)
  const directVtt = await (await fetch(`${directSub.url}?at=${at}`)).text()
  check(/Line 21\b/.test(directVtt), 'captions where it seeked to', [...directVtt.matchAll(/Line (\d+)/g)].map(m => m[1]).join(','))
  await sameAsDirect(p.url, `${origin}/m/token999/direct.mkv`, 'direct file')
  const direct = await captionAudio(p.url, false)
  check(direct > 0.01, 'direct file: the auto-caption player can read the sound', `peak ${direct.toFixed(2)}`)
  await matching(p.url, 'direct file')
  await sleep(2000)
  check(repeated(directFile.served.sent) === 0, 'Chromium, captions and the segment reader share one download', `fetched ${MB(total(directFile.served.sent))} of ${MB(directFile.data.length)}`)
  check(bounded(directFile.served), 'every request to the tunnel has an end', `${directFile.served.ranges.length} requests`)

  // ── Switching files and back, then Reload, with the calls the app makes (each used to download it all again) ──
  torrentioRelease()
  for (const f of files.values()) { f.served.sent.length = 0; f.served.ranges.length = 0; f.served.purposes.length = 0 }
  const first = await torrentioResolve(directSource.id)
  await play(first.url, false)
  await sleep(1500)
  const other = await torrentioResolve(remuxSource.id)
  await play(other.url, true)
  await sleep(1500)
  const oldAddress = await fetch(first.url, { headers: { Range: 'bytes=0-999' } })
  await oldAddress.arrayBuffer()
  check(oldAddress.status === 206, 'after switching files, the first one’s address still answers', `HTTP ${oldAddress.status}`)
  const back = await torrentioResolve(directSource.id)
  const backMs = await play(back.url, false)
  check(backMs > 0 && backMs < 10000, 'switching back plays the first file again', `${backMs} ms`)
  await sleep(1000)
  check(repeated(directFile.served.sent) === 0 && repeated(remuxFile.served.sent) === 0, 'switching there and back downloads nothing twice',
    `repeated ${MB(repeated(directFile.served.sent) + repeated(remuxFile.served.sent))}`)
  torrentioRelease(true) // Reload
  const reloaded = await torrentioResolve(directSource.id)
  await play(reloaded.url, false)
  await sleep(1000)
  check(repeated(directFile.served.sent) === 0, 'Reload downloads nothing twice', `repeated ${MB(repeated(directFile.served.sent))}`)

  // ── With the resume cache on (a resume key): the cache reads the file through the resume cache's server ──
  // The resume cache treats the first 16 MiB as header and index, and only a read past 24 MiB as playing, so this
  // part needs files of real size (the ones above are ~12 MB). Grain makes the encoder use its whole bitrate.
  torrentioRelease()
  files.clear()
  for (const [name, audio] of [['converted-big.mkv', ['-c:a', 'ac3', '-b:a', '192k']], ['direct-big.mkv', ['-c:a', 'aac', '-b:a', '128k']]] as const) {
    files.set(name, { data: readFileSync(makeMedia(name, [...audio], true)), served: { sent: [], ranges: [], purposes: [] } })
  }
  const bigStreams = await torrentioStreams('tt0000001', 1, 1)
  const bigRemux = bigStreams.find(s => /AC3/.test(s.name))!
  const bigDirect = bigStreams.find(s => /AAC/.test(s.name))!
  const resetServed = (f: { served: Served }) => { f.served.sent.length = 0; f.served.ranges.length = 0; f.served.purposes.length = 0 }
  for (const [label, source, file, hls] of [['converted file', bigRemux, files.get('converted-big.mkv')!, true], ['direct file', bigDirect, files.get('direct-big.mkv')!, false]] as const) {
    const key = `e2e:${hls ? 'converted' : 'direct'}`
    torrentioRelease()
    resetServed(file)
    const q = await torrentioResolve(source.id, key)
    check(!!q.resumeId, `${label} with the resume cache: the stream is tied to a saved copy`, String(q.resumeId))
    check(hls ? q.format === 'hls' : /\/f\//.test(q.url), `${label} with the resume cache: plays the same way as without it`, q.url.slice(0, 60))
    const ms = await play(q.url, hls)
    check(ms > 0 && ms < 10000, `${label} with the resume cache: starts playing`, `${ms} ms`)
    await sleep(2500)
    const sk = await seek(200)
    check(sk > 0 && sk < 10000, `${label} with the resume cache: seeking far ahead plays again`, `${sk} ms`)
    await sleep(3000)
    check(repeated(file.served.sent) === 0, `${label} with the resume cache: no byte is downloaded twice`, `fetched ${MB(total(file.served.sent))}`)
    check(bounded(file.served), `${label} with the resume cache: every request to the tunnel has an end`, `${file.served.ranges.length} requests`)
    // The viewer leaves: what was downloaded and not played is kept.
    await noteToResumeCache(q.resumeId!)
    const at = await position()
    existingService()!.finish(q.resumeId!, at, 0)
    torrentioRelease()
    const saved = await instantFile(key, at)
    check(!!saved && saved.savedUntil > at, `${label} with the resume cache: what was downloaded ahead is kept`, saved ? `saved to ${Math.round(saved.savedUntil)} s, left at ${Math.round(at)} s` : 'nothing saved')
    if (!saved) continue
    // Played again: the saved copy starts at once, then the file's new link takes over without the player noticing.
    const instantMs = await play(saved.url, hls)
    check(instantMs > 0 && instantMs < 10000, `${label} with the resume cache: starts from the saved copy`, `${instantMs} ms`)
    const before = file.served.ranges.length
    const next = await torrentioResolve(source.id, key)
    check(next.url === saved.url && next.resumeId === saved.id, `${label} with the resume cache: the file takes over at the same address`, next.url.slice(0, 60))
    // Past the saved part, so the rest has to come from the tunnel.
    await seek(250)
    await sleep(3000)
    check(!hls || next.subtitles.some(s => /English/.test(s.label)), `${label} with the resume cache: its captions are offered after the takeover`, next.subtitles.map(s => s.label).join(', '))
    check(bounded(file.served), `${label} with the resume cache: requests after the takeover have an end`, `${file.served.ranges.length} requests`)
    // player → Quick Resume → download cache → tunnel: every request the tunnel sees is the cache's, in bounded pieces.
    const after = file.served.purposes.slice(before)
    const sizes = file.served.ranges.slice(before).map(r => { const m = /^bytes=(\d+)-(\d+)$/.exec(r); return m ? Number(m[2]) - Number(m[1]) + 1 : Infinity })
    check(after.length > 0 && after.every(x => /^cache blocks=\d+-\d+ for=/.test(x)), `${label} with the resume cache: after the takeover the tunnel is only read by the download cache`, [...new Set(after.map(x => x.replace(/blocks=\S+ /, '')))].join(' | ') || 'no requests')
    check(sizes.every(n => n <= 16 * 1048576), `${label} with the resume cache: in pieces of 16 MB at most`, `largest ${MB(Math.max(0, ...sizes))}`)
    await noteToResumeCache(next.resumeId!)
    existingService()!.finish(next.resumeId!, await position(), 0)
  }

  // ── Quick Resume on: another file and back. The copy saved afterwards still holds the file's header ──
  const big = files.get('direct-big.mkv')!
  torrentioRelease()
  resetServed(big)
  const watch = async (id: string, hls: boolean) => {
    const r = await torrentioResolve(id, 'e2e:switch')
    await play(r.url, hls)
    await seek(200)
    await sleep(2500)
    await noteToResumeCache(r.resumeId!)
    const at = await position()
    existingService()!.finish(r.resumeId!, at, 0)
    return at
  }
  await watch(bigDirect.id, false)
  await watch(bigRemux.id, true)
  const left = await watch(bigDirect.id, false)
  torrentioRelease()
  const copy = await instantFile('e2e:switch', left)
  check(!!copy, 'after switching back, a copy is saved', copy ? `to ${Math.round(copy.savedUntil)} s` : 'nothing')
  if (copy) {
    // No link is attached: only what is on disk can answer.
    const head = await Promise.race([fetch(copy.url, { headers: { Range: 'bytes=0-1048575' } }).then(r => r.arrayBuffer()).then(b => b.byteLength), sleep(5000).then(() => 0)])
    check(head === 1048576, 'and its header plays from disk before any link', `${head} bytes`)
    existingService()!.discard(copy.id)
  }

  torrentioRelease()
  win.destroy()
  stopRemux()
  stopCache()
  tunnel.close()
  const log = join(work, 'logs', 'playback.log')
  console.log(`playback log: ${existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0} lines in ${log}`)
  console.log(failures ? `${failures} failed` : 'all passed')
  app.exit(failures ? 1 : 0)
}

main().catch(err => { console.error(err); app.exit(1) })
