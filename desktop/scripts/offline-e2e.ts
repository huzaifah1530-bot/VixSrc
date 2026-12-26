// npm run test:offline - downloads inside Electron, against a fake Vela Tunnel: the tunnel must hand out download
// links; setup lists the files; a download runs, pauses, carries on with a Range from where it was, survives a dropped
// connection and an expired link, and comes out byte for byte the same; it then plays from disk (directly, or converted
// to HLS) and is deleted. Nothing goes to Real-Debrid; caption lookups may reach the internet.
import { app, BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { OfflineDownload } from '../src/shared/types'
import { ffmpegBin, ffmpegDir } from '../src/main/media/ffmpeg'
import { stopRemux } from '../src/main/media/remux'
import { setTunnelConnection, torrentioRelease } from '../src/main/resolvers/torrentio'
import { tunnelHello } from '../src/main/resolvers/tunnel'
import { offlineCandidates, offlineCaptions, offlineList, offlinePause, offlinePlay, offlineRemove, offlineResume, offlineStart, offlineStartStream, startDownloads, stopDownloads } from '../src/main/offline/downloads'
import { stopOfflineServer } from '../src/main/offline/server'

const desktop = resolve(__dirname, '..')
const work = join(tmpdir(), 'vela-offline-e2e')
rmSync(join(work, 'user'), { recursive: true, force: true })
mkdirSync(work, { recursive: true })
app.setPath('userData', join(work, 'user'))
process.env.VELA_FFMPEG_DIR ??= join(desktop, 'resources', 'ffmpeg')
const SECONDS = 120

let failures = 0
function check(ok: boolean, what: string, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
  if (!ok) failures++
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

function makeMedia(name: string, audio: string[]): string {
  const out = join(work, name)
  if (existsSync(out)) return out
  const srt = join(work, 'subs.srt')
  const stamp = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`
  writeFileSync(srt, Array.from({ length: SECONDS / 10 }, (_, i) => `${i + 1}\n${stamp(i * 10 + 1)} --> ${stamp(i * 10 + 4)}\nLine ${i + 1}\n`).join('\n'))
  console.log(`making ${name}…`)
  execFileSync(ffmpegBin(ffmpegDir()!, 'ffmpeg'), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'cellauto=s=24x14:rule=30:rate=6:random_seed=5:scroll=1:full=1,scale=640:360:flags=neighbor,fps=24,noise=alls=30:allf=t,format=yuv420p',
    '-f', 'lavfi', '-i', 'anoisesrc=colour=pink:amplitude=0.4:seed=7:sample_rate=48000', '-i', srt,
    '-t', String(SECONDS), '-map', '0:v', '-map', '1:a', '-map', '2:s',
    '-c:v', 'libopenh264', '-b:v', '2M', '-g', '48', ...audio, '-ac', '2', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', '-f', 'matroska', out + '.part'
  ])
  renameSync(out + '.part', out)
  return out
}

// ── Fake Vela Tunnel ─────────────────────────────────────────────────
const files = new Map<string, Buffer>()
let origin = ''
let tunnel: Server
/** What the fake tunnel says and does. */
const fake = {
  offlineDownloads: false,
  /** Bytes a second it sends media at. */
  rate: 6 * 1024 * 1024,
  /** Cuts the next download request after this many bytes. */
  dropAfter: 0,
  /** Answers the next download request with 410 (the link expired). */
  gone: false,
  /** Cuts the download being sent now. */
  cutNow: false,
  /** Answers the next download request with the whole file, ignoring its range. */
  ignoreRange: false,
  resolves: 0,
  downloadLinks: 0,
  ranges: [] as string[],
  purposes: [] as string[]
}

function startTunnel(): Promise<void> {
  tunnel = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '')
    if (url === '/v1/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ app: 'vela-tunnel', nickname: 'test', allowDownloads: true, ...(fake.offlineDownloads ? { offlineDownloads: true } : {}), realDebrid: { connected: true, premium: true } }))
      return
    }
    const list = /\/stream\/(series\/tt0000001:1:1|movie\/tt0000002)\.json$/.exec(url)
    if (list) {
      const wanted = list[1].startsWith('movie') ? 'movie.mkv' : 'episode.mkv'
      const streams = [...files.keys()].filter(n => n === wanted).map(name => ({
        name: '[RD+] Torrentio\n1080p',
        title: `Test.${name}.1080p.WEB.H264${name.startsWith('movie') ? '.AAC' : '.AC3'}-GRP\n💾 40 MB 👤 9`,
        url: `${origin}/resolve/realdebrid/pw/${(name.startsWith('movie') ? 'a' : 'b').repeat(40)}/null/0/${name}`,
        behaviorHints: { filename: name }
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ streams }))
      return
    }
    const resolveMatch = /^\/resolve\/realdebrid\/pw\/\w+\/null\/0\/([^?]+)(\?dl=1)?$/.exec(url)
    if (resolveMatch) {
      fake.resolves++
      const dl = !!resolveMatch[2]
      if (dl) fake.downloadLinks++
      res.writeHead(302, { Location: `${origin}/m/${dl ? 'dl' : 'st'}${fake.resolves}/${resolveMatch[1]}` }).end()
      return
    }
    const media = /^\/m\/(dl|st)\d+\/(.+)$/.exec(url)
    const data = media && files.get(media[2])
    if (!data) { res.writeHead(404).end(); return }
    const range = String(req.headers.range ?? '')
    const download = media[1] === 'dl'
    if (download) { fake.ranges.push(range); fake.purposes.push(String(req.headers['x-vela-purpose'] ?? '')) }
    if (download && fake.gone) { fake.gone = false; res.writeHead(410, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'link_expired', message: 'expired' } })); return }
    const ignored = download && fake.ignoreRange && !!range
    if (ignored) fake.ignoreRange = false
    const m = ignored ? null : /^bytes=(\d+)-(\d*)$/.exec(range)
    const start = m ? +m[1] : 0, end = m && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(m ? { 'Content-Range': `bytes ${start}-${end}/${data.length}` } : {}) })
    let at = start
    const cut = download && fake.dropAfter > 0 ? start + fake.dropAfter : Infinity
    if (download) fake.dropAfter = 0
    let closed = false
    res.on('close', () => { closed = true })
    const tick = () => {
      if (closed) return
      if (at >= cut || (download && fake.cutNow)) { fake.cutNow = false; res.destroy(); return }
      const to = Math.min(end, at + Math.floor(fake.rate / 20) - 1, Number.isFinite(cut) ? cut - 1 : end)
      res.write(data.subarray(at, to + 1))
      at = to + 1
      if (at > end) { res.end(); return }
      setTimeout(tick, 50)
    }
    tick()
  })
  return new Promise(r => tunnel.listen(0, '127.0.0.1', () => { origin = `http://127.0.0.1:${(tunnel.address() as AddressInfo).port}`; r() }))
}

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
async function play(url: string, hls: boolean): Promise<number> {
  return js<number>(`(async () => {
    const v = document.getElementById('v')
    if (window.h) { window.h.destroy(); window.h = null }
    v.removeAttribute('src'); v.load()
    const t0 = performance.now()
    if (${hls}) { const h = new Hls({ enableWorker: true }); window.h = h; h.loadSource(${JSON.stringify(url)}); h.attachMedia(v) }
    else v.src = ${JSON.stringify(url)}
    await Promise.race([v.play(), new Promise(r => setTimeout(r, 30000))])
    while (v.currentTime < 0.5) { await new Promise(r => setTimeout(r, 50)); if (performance.now() - t0 > 30000) return -1 }
    return Math.round(performance.now() - t0)
  })()`)
}

const find = (id: string) => offlineList().find(d => d.id === id)
async function until(what: string, test: () => boolean, ms = 60_000) {
  const t0 = Date.now()
  while (!test()) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(100) }
}

const title = (type: 'movie' | 'tv', tmdbId: string, imdbId: string) => ({ tmdbId, type, title: type === 'movie' ? 'Test Movie' : 'Test Show', description: 'A test.', year: '2026', imdbId })

async function main() {
  await app.whenReady()
  const movie = makeMedia('movie.mkv', ['-c:a', 'aac', '-b:a', '128k'])
  const episode = makeMedia('episode.mkv', ['-c:a', 'ac3', '-b:a', '192k'])
  files.set('movie.mkv', readFileSync(movie))
  files.set('episode.mkv', readFileSync(episode))
  await startTunnel()
  await setTunnelConnection(origin.replace('http://', ''), 'pw')
  let changes = 0
  await startDownloads(() => { changes++ })
  await openPage()

  // A tunnel that doesn't hand out download links (before 0.3.0) is told to update.
  const old = await offlineCandidates('tt0000002').then(() => '', err => (err as Error).message)
  check(/needs an update/.test(old), 'a tunnel without download links says it needs an update', old)

  fake.offlineDownloads = true
  await tunnelHello(true)
  const setup = await offlineCandidates('tt0000002')
  check(setup.sources.length === 1 && /1080p/.test(setup.sources[0].name), 'setup lists the file Real-Debrid has', setup.sources.map(s => s.name).join(' / '))
  check(setup.freeBytes === null || setup.freeBytes > 0, 'and the free space', String(setup.freeBytes))
  const captions = await offlineCaptions(setup.setup, setup.sources[0].id)
  check(Array.isArray(captions), 'caption tracks can be listed for it', `${captions.length} found`)

  // ── A movie: pause, carry on, a dropped connection, an expired link ──
  fake.rate = 3 * 1024 * 1024
  const started = await offlineStart({ setup: setup.setup, sourceId: setup.sources[0].id, captionId: null, title: title('movie', '9002', 'tt0000002') })
  const id = started.id
  check(id === 'movie-9002', 'the download is named after the title', id)
  await until('bytes', () => (find(id)?.bytes ?? 0) > 2 * 1024 * 1024)
  await sleep(1500)
  const live = find(id)!
  check(live.state === 'downloading' && live.speed > 0 && live.eta !== null, 'while it runs it has a speed and a time left', `${(live.speed / 1048576).toFixed(1)} MB/s, ${Math.round(live.eta ?? -1)} s left`)
  check(fake.downloadLinks >= 1 && fake.purposes.every(p => p === 'download'), 'it asked the tunnel for a download link, and says what it is for', `${fake.downloadLinks} link(s), ${[...new Set(fake.purposes)].join(',')}`)
  offlinePause(id)
  await until('paused', () => find(id)?.state === 'paused')
  const pausedAt = find(id)!.bytes
  await sleep(1200)
  check(find(id)!.bytes === pausedAt, 'paused, nothing more comes in', `${pausedAt} bytes`)
  fake.dropAfter = 1024 * 1024
  offlineResume(id)
  await until('another request', () => fake.ranges.length >= 2)
  check(fake.ranges[1] === `bytes=${pausedAt}-`, 'it carries on from where it was paused', fake.ranges[1])
  await until('the drop', () => fake.ranges.length >= 3, 30_000)
  const dropRange = /^bytes=(\d+)-$/.exec(fake.ranges[2])
  check(!!dropRange && Number(dropRange[1]) > pausedAt, 'after a dropped connection it carries on from what it has', fake.ranges[2])
  // A server that ignores the range once: what is on disk stays, and the next request carries on from it.
  const ranged = fake.ranges.length
  fake.ignoreRange = true
  fake.cutNow = true
  await until('the range to be ignored and asked again', () => fake.ranges.length >= ranged + 2, 30_000)
  const kept = /^bytes=(\d+)-$/.exec(fake.ranges[ranged + 1] ?? '')
  check(!!kept && Number(kept[1]) > pausedAt, 'a server ignoring the range doesn’t make it start again', `${fake.ranges[ranged]} then ${fake.ranges[ranged + 1]}`)
  const linksBefore = fake.downloadLinks
  fake.gone = true
  fake.cutNow = true
  await until('a new link', () => fake.downloadLinks > linksBefore, 30_000)
  check(true, 'an expired link is asked for again', `${fake.downloadLinks - linksBefore} new`)
  fake.rate = 20 * 1024 * 1024
  await until('done', () => find(id)?.state === 'done', 120_000)
  const saved = readFileSync(join(work, 'user', 'Downloads', id, 'video.mkv'))
  check(sha(saved) === sha(files.get('movie.mkv')!), 'the saved file is the same, byte for byte', `${saved.length} bytes`)
  check(!existsSync(join(work, 'user', 'Downloads', id, 'video.mkv.part')), 'and the partial file is gone')
  check(changes > 5, 'the windows were told as it went', `${changes} changes`)

  // ── It plays from disk, with its own captions ──
  const played = await offlinePlay(id)
  check(/^http:\/\/127\.0\.0\.1:\d+\//.test(played.url) && played.format !== 'hls', 'a file Chromium can play is played as it is, from this PC', `${played.format} ${played.url.replace(/[0-9a-f]{32}/, '…')}`)
  check(played.subtitles.some(s => s.origin === 'file'), 'with the subtitles inside the file', played.subtitles.map(s => s.label).join(', '))
  check((await play(played.url, false)) > 0, 'and it plays')
  const seekable = await fetch(played.url, { headers: { Range: 'bytes=1000-1999' } })
  check(seekable.status === 206 && (await seekable.arrayBuffer()).byteLength === 1000, 'the local file answers ranges (seeking)')

  // ── An episode that needs converting ──
  const epSetup = await offlineCandidates('tt0000001', 1, 1)
  const ep = await offlineStart({ setup: epSetup.setup, sourceId: epSetup.sources[0].id, captionId: null, title: title('tv', '9001', 'tt0000001'), episode: { season: 1, episode: 1, name: 'Pilot', overview: 'The first one.', runtime: 2 } })
  check(ep.id === 'tv-9001-s1e1', 'an episode is named after its show, season and episode', ep.id)
  const again = await offlineStart({ setup: epSetup.setup, sourceId: epSetup.sources[0].id, captionId: null, title: title('tv', '9001', 'tt0000001'), episode: { season: 1, episode: 1, name: 'Pilot', overview: '' } }).then(() => '', err => (err as Error).message)
  check(/already/.test(again), 'the same episode can’t be started twice', again)
  await until('episode done', () => find(ep.id)?.state === 'done', 120_000)
  const epPlay = await offlinePlay(ep.id)
  check(epPlay.format === 'hls', 'AC-3 sound is converted while it plays, as for a stream', epPlay.format)
  check((await play(epPlay.url, true)) > 0, 'and it plays')
  torrentioRelease()

  // ── A server that only streams: its HLS stream is saved, segment by segment ──
  const hlsDir = join(work, 'hls')
  if (!existsSync(join(hlsDir, 'index.m3u8'))) {
    mkdirSync(hlsDir, { recursive: true })
    execFileSync(ffmpegBin(ffmpegDir()!, 'ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y', '-i', movie, '-map', '0:v', '-map', '0:a', '-c', 'copy',
      '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(hlsDir, 'seg%03d.ts'), join(hlsDir, 'index.m3u8')])
  }
  // Signed addresses: `tok` changes after 10 segments, and old ones are refused (403), as hosts do when they expire.
  let tok = 1, served = 0, refused = 0
  // One segment is cut halfway once: it must carry on from what it got (a Range), not start again.
  let cutOnce = true
  const segmentRanges: string[] = []
  // seg012 answers 429 the first time: everything waits 10 s, then carries on.
  let limited = 0
  const seg12: number[] = []
  const soundHits = { it: 0, en: 0 }
  const hls = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    if (u.pathname === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(`#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="audio-it.m3u8?tok=${tok}"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio-en.m3u8?tok=${tok}"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"\nlow.m3u8?tok=${tok}\n#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="aud"\nhigh.m3u8?tok=${tok}\n`)
      return
    }
    if (Number(u.searchParams.get('tok')) !== tok) { refused++; res.writeHead(403).end(); return }
    // Two languages of sound (VixSrc has Italian and English): only the one the player would pick is saved.
    const lang = /^\/audio-(it|en)\.m3u8$/.exec(u.pathname)
    if (lang) {
      const text = readFileSync(join(hlsDir, 'index.m3u8'), 'utf8').replace(/^(seg\d+\.ts)$/gm, `${lang[1]}/$1?tok=${tok}`)
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(text)
      return
    }
    const sound = /^\/(it|en)\/(seg\d+\.ts)$/.exec(u.pathname)
    if (sound && existsSync(join(hlsDir, sound[2]))) {
      soundHits[sound[1] as 'it' | 'en']++
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(readFileSync(join(hlsDir, sound[2])))
      return
    }
    if (u.pathname === '/high.m3u8' || u.pathname === '/low.m3u8') {
      const text = readFileSync(join(hlsDir, 'index.m3u8'), 'utf8').replace(/^(seg\d+\.ts)$/gm, `$1?tok=${tok}`)
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(text)
      return
    }
    const seg = /^\/(seg\d+\.ts)$/.exec(u.pathname)
    if (seg && existsSync(join(hlsDir, seg[1]))) {
      const body = readFileSync(join(hlsDir, seg[1]))
      if (seg[1] === 'seg012.ts') {
        seg12.push(Date.now())
        if (limited++ === 0) { res.writeHead(429, { 'Retry-After': '1' }).end(); return }
      }
      const r = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ''))
      if (seg[1] === 'seg005.ts') segmentRanges.push(String(req.headers.range ?? ''))
      if (seg[1] === 'seg005.ts' && cutOnce && !r) {
        cutOnce = false
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length })
        res.write(body.subarray(0, Math.floor(body.length / 2)))
        setTimeout(() => res.destroy(), 100)
        return
      }
      if (++served === 10) tok++
      if (r) {
        const from = Number(r[1])
        res.writeHead(206, { 'Content-Type': 'video/mp2t', 'Content-Range': `bytes ${from}-${body.length - 1}/${body.length}`, 'Content-Length': body.length - from }).end(body.subarray(from))
        return
      }
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length }).end(body)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => hls.listen(0, '127.0.0.1', () => r()))
  const hlsOrigin = `http://127.0.0.1:${(hls.address() as AddressInfo).port}`
  const segments = readFileSync(join(hlsDir, 'index.m3u8'), 'utf8').split('\n').filter(l => /^seg\d+\.ts$/.test(l)).length
  const st = await offlineStartStream({
    title: title('movie', '9003', 'tt0000003'), name: 'Direct stream',
    recipe: { kind: 'web', server: 'TestSrc', pageUrl: `${hlsOrigin}/master.m3u8`, name: 'Direct stream' }
  })
  await until('stream done', () => find(st.id)?.state === 'done' || find(st.id)?.state === 'failed', 120_000)
  const streamDone = find(st.id)!
  check(streamDone.state === 'done', 'a stream-only server’s stream is saved', streamDone.error ?? `${segments} segments`)
  check(refused > 0 && served >= segments, 'when its addresses expire halfway it finds the stream again and carries on', `${refused} refused, ${served} segments served`)
  check(seg12.length >= 2 && seg12[1] - seg12[0] >= 9_500, 'a 429 waits 10 seconds, then carries on by itself', seg12.length >= 2 ? `asked again after ${((seg12[1] - seg12[0]) / 1000).toFixed(1)} s` : `${seg12.length} request(s)`)
  check(segmentRanges.length >= 2 && /^bytes=\d+-$/.test(segmentRanges[1]), 'a segment cut halfway carries on from what it got', segmentRanges.join(' then '))
  const savedSeg = readFileSync(join(work, 'user', 'Downloads', st.id, 'hls', 'v1-s5.ts'))
  check(sha(savedSeg) === sha(readFileSync(join(hlsDir, 'seg005.ts'))), 'and comes out the same, byte for byte')
  const savedHls = readFileSync(join(work, 'user', 'Downloads', st.id, 'hls', 'm.m3u8'), 'utf8')
  check(soundHits.en > 0 && soundHits.it === 0, 'only the English sound is saved, not every language', `it ${soundHits.it}, en ${soundHits.en}`)
  check(/v1\.m3u8/.test(savedHls) && !/v0\.m3u8/.test(savedHls), 'only the best variant is kept', savedHls.split('\n').filter(l => l.endsWith('.m3u8')).join(','))
  const streamPlay = await offlinePlay(st.id)
  check(streamPlay.format === 'hls' && /\/h\/movie-9003\/m\.m3u8$/.test(streamPlay.url), 'it plays from this PC as HLS', streamPlay.url.replace(/[0-9a-f]{32}/, '…'))
  hls.close()
  check((await play(streamPlay.url, true)) > 0, 'and it plays with nothing but the saved files')
  await offlineRemove(st.id)

  // ── Deleting ──
  const left = await offlineRemove(id)
  check(!left.some(d => d.id === id) && !existsSync(join(work, 'user', 'Downloads', id)), 'deleting removes it and its folder')
  check(existsSync(join(work, 'user', 'Downloads', 'tv-9001-s1e1', 'video.mkv')), 'the other download stays')
  const index = JSON.parse(readFileSync(join(work, 'user', 'Downloads', 'downloads.json'), 'utf8')) as { items: OfflineDownload[] }
  check(index.items.length === 1 && index.items[0].id === 'tv-9001-s1e1', 'downloads.json lists what is left')
  await offlineRemove(ep.id)

  stopDownloads()
  win.destroy()
  stopRemux()
  stopOfflineServer()
  tunnel.close()
  console.log(failures ? `${failures} failed` : 'all passed')
  app.exit(failures ? 1 : 0)
}
main().catch(err => { console.error(err); app.exit(1) })
