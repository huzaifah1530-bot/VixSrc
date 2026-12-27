// Downloads: movies and episodes saved on this PC so they play with no connection. Only Torrentio files (through a
// Real-Debrid key or a Vela Tunnel) can be downloaded. Each one is a folder in userData\Downloads with the video,
// the caption track chosen with it and a picture of the episode; a title's poster and backdrop are in a folder of
// their own, shared by its episodes. downloads.json lists them all.
//
// A download fetches the file in one ranged request and carries on from the bytes already on disk after a pause, a
// dropped connection or a restart. Its link is asked for again when it has expired or Real-Debrid drops it. Through a
// tunnel it asks for a download link (`?dl=1`): the tunnel checks the password may download, and gives what streams
// leave of its bandwidth to downloads.
import { app, net } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readFile, statfs, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type {
  ExternalSubtitle, OfflineCaptionChoice, OfflineDownload, OfflineEpisode, OfflinePlayable, OfflineSetup, OfflineStartRequest, OfflineState, OfflineTitle
} from '@shared/types'
import { sourceSimilarity } from '@shared/sourceMatch'
import { DESKTOP_UA } from '../http'
import { deviceHeader } from '../device'
import { cachedFiles, connection, infoHash, resolveLink, titlePath, type ListedFile } from '../resolvers/torrentio'
import { tunnelHello } from '../resolvers/tunnel'
import { findThirdParty, thirdPartyChoices, thirdPartyTracks, type ThirdPartyCandidates, type ThirdPartyChoice } from '../subtitles/thirdParty'
import { ffmpegDir, planPlayback, probe } from '../media/ffmpeg'
import { closeRemux, embeddedSubtitles, focusFile, forgetSubtitles, openRemux, remoteSubtitle, remuxedLines } from '../media/remux'
import { trackSync, type SyncSource } from '../subtitles/sync'
import { artUrl, captionUrl, startOfflineServer, streamUrl, subUrl, videoUrl } from './server'
import { downloadStream, RateLimited, retryAfter, streamComplete, StreamError, type StreamTarget } from './hls'
import { resolveStreams } from '../resolvers/streams'
import * as animeSite from '../resolvers/animekai'

/**
 * How a server that only streams finds its stream again (the addresses expire): a web server's page for the movie or
 * episode, or an anime site's episode with the sound (Sub, Dub) and quality chosen.
 */
export type StreamRecipe =
  | { kind: 'web'; server: string; pageUrl: string; name: string }
  | { kind: 'anime'; server: string; base: string; episodeIds: string; audio?: 'Sub' | 'Dub'; quality?: string }

/** Downloads running at once; the rest wait their turn. */
const MAX_ACTIVE = 2
/** Real-Debrid sending nothing for this long ends the request; the download carries on with a new one. */
const STALL_MS = 30_000
/** Seconds between tries after something went wrong (the last one repeats). */
const BACKOFF = [2, 5, 10, 20, 30, 60]
/** Tries that fail for a reason other than the connection before the download stops with that reason. */
const MAX_FAILURES = 8
/** A link this old is asked for again before it is used (tunnel download links last a week). */
const LINK_AGE_MS = 6 * 24 * 3600_000
/** Kept free on the disk on top of what a download needs. */
const SPARE_BYTES = 512 * 1024 * 1024
const SPEED_WINDOW_MS = 8_000

const root = () => join(app.getPath('userData'), 'Downloads')
const indexPath = () => join(root(), 'downloads.json')

/** What downloads.json keeps of a download (speed, time left and picture addresses are worked out as it runs). */
interface Saved {
  id: string
  title: OfflineTitle
  episode?: OfflineEpisode
  source: OfflineDownload['source']
  caption: OfflineDownload['caption']
  state: OfflineState
  error?: string
  bytes: number
  total: number
  createdAt: number
  completedAt?: number
  /** The video's extension: mkv, mp4, webm (a saved stream: m3u8). */
  ext: string
  /** The file's ETag or Last-Modified when it started: sent as If-Range, so a file that changed starts again and one that didn't carries on. */
  validator?: string
  /** A saved stream (VixSrc, anime) rather than a Torrentio file, and how to find it again. */
  stream?: StreamRecipe
  /** Labels of the subtitle tracks that came with the stream (anime), saved as subs/<n>.vtt. */
  subtitles?: string[]
}

/** A download that stops for good, with the reason the viewer sees. */
class Fatal extends Error {}

const items = new Map<string, Saved>()
const running = new Map<string, Transfer>()
/** Caption tracks chosen for downloads whose text couldn't be fetched yet (tried again when the video is done). */
const pendingCaptions = new Map<string, ThirdPartyChoice>()
let notify: () => void = () => {}
let loaded = false

/** `movie-603`, `tv-1399`, or for the anime catalogue (`kai:<slug>`) `tv-kai-<slug>`. */
const titleKey = (t: Pick<OfflineTitle, 'type' | 'tmdbId'>) => `${t.type}-${t.tmdbId}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60)
const idFor = (t: OfflineTitle, e?: OfflineEpisode) => (e ? `${titleKey(t)}-s${e.season}e${e.episode}` : titleKey(t))
const dirOf = (id: string) => join(root(), id)
const videoPath = (s: Saved) => join(dirOf(s.id), `video.${s.ext}`)
const partPath = (s: Saved) => `${videoPath(s)}.part`
const captionPath = (id: string) => join(dirOf(id), 'caption.vtt')
const streamDir = (id: string) => join(dirOf(id), 'hls')

// ── Saving the list ─────────────────────────────────────────────────
let saveTimer: ReturnType<typeof setTimeout> | null = null
function saveNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
  try {
    mkdirSync(root(), { recursive: true })
    const tmp = indexPath() + '.tmp'
    writeFileSync(tmp, JSON.stringify({ version: 1, items: [...items.values()] }))
    renameSync(tmp, indexPath())
  } catch (err) { console.error('Downloads: couldn’t save the list:', err) }
}
/** Progress is saved every few seconds, not on every chunk. */
function saveSoon() {
  if (!saveTimer) saveTimer = setTimeout(saveNow, 5000)
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null
let lastNotify = 0
/** Tells the windows something changed, at most a few times a second. */
function changed() {
  if (notifyTimer) return
  const wait = Math.max(0, 400 - (Date.now() - lastNotify))
  notifyTimer = setTimeout(() => { notifyTimer = null; lastNotify = Date.now(); notify() }, wait)
}

function load() {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(readFileSync(indexPath(), 'utf8')) as { items?: Saved[] }
    for (const s of raw.items ?? []) {
      if (!s || typeof s.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(s.id) || !s.title || !s.source) continue
      // What was running when Vela closed carries on.
      if (s.state === 'downloading' || s.state === 'waiting') s.state = 'queued'
      const present = s.stream ? streamComplete(streamDir(s.id)) : existsSync(videoPath(s))
      if (s.state === 'done' && !present) { s.state = 'failed'; s.error = 'The saved file is missing. Download it again.'; s.bytes = 0 }
      if (s.state !== 'done' && !s.stream) s.bytes = fileSize(partPath(s))
      items.set(s.id, s)
    }
  } catch { /* no downloads yet */ }
  // Folders of downloads that were deleted while their file was still open (Windows keeps those).
  const keep = new Set([...items.values()].flatMap(s => [s.id, titleKey(s.title)]))
  try {
    for (const e of readdirSync(root(), { withFileTypes: true })) if (e.isDirectory() && !keep.has(e.name)) rmSync(join(root(), e.name), { recursive: true, force: true })
  } catch { /* nothing to tidy */ }
}

const fileSize = (path: string) => { try { return statSync(path).size } catch { return 0 } }

// ── What the windows see ────────────────────────────────────────────
function view(s: Saved): OfflineDownload {
  const t = running.get(s.id)
  const speed = t?.speed() ?? 0
  const left = s.total > 0 ? s.total - s.bytes : 0
  const key = titleKey(s.title)
  const stamp = s.createdAt
  return {
    id: s.id, title: s.title, episode: s.episode, source: s.source, caption: s.caption, state: s.state, error: s.error,
    bytes: s.bytes, total: s.total, speed, eta: s.state === 'downloading' && speed > 0 && left > 0 ? left / speed : null,
    createdAt: s.createdAt, completedAt: s.completedAt,
    art: {
      ...(existsSync(join(dirOf(key), 'poster.jpg')) ? { poster: artUrl(key, 'poster', stamp) } : {}),
      ...(existsSync(join(dirOf(key), 'backdrop.jpg')) ? { backdrop: artUrl(key, 'backdrop', stamp) } : {}),
      ...(existsSync(join(dirOf(s.id), 'still.jpg')) ? { still: artUrl(s.id, 'still', stamp) } : {})
    }
  }
}

export function offlineList(): OfflineDownload[] {
  load()
  return [...items.values()].sort((a, b) => b.createdAt - a.createdAt).map(view)
}

/** For the local server: the file to send for a download id and kind. */
function fileFor(id: string, kind: 'video' | 'caption' | 'poster' | 'backdrop' | 'still' | `hls:${string}` | `sub:${string}`): string | null {
  if (kind === 'poster' || kind === 'backdrop') return join(dirOf(id), `${kind}.jpg`)
  const s = items.get(id)
  if (!s) return null
  if (kind.startsWith('hls:')) return s.stream && s.state === 'done' ? join(streamDir(id), kind.slice(4)) : null
  if (kind.startsWith('sub:')) return join(dirOf(id), 'subs', kind.slice(4))
  if (kind === 'video') return s.state === 'done' ? videoPath(s) : null
  if (kind === 'caption') return s.caption?.saved ? captionPath(id) : null
  return join(dirOf(id), 'still.jpg')
}

/** Starts the downloads that were running when Vela closed. `onChange` is called when the list changes. */
export async function startDownloads(onChange: () => void) {
  notify = onChange
  load()
  await startOfflineServer(fileFor)
  pump()
}

// ── Pictures and captions ───────────────────────────────────────────
async function saveImage(path: string, tmdbPath: string | null | undefined, size: string) {
  if (!tmdbPath || existsSync(path) || !(/^\/[\w.-]+$/.test(tmdbPath) || tmdbPath.startsWith('https://'))) return
  try {
    const url = tmdbPath.startsWith('https://') ? tmdbPath : `https://image.tmdb.org/t/p/${size}${tmdbPath}`
    const res = await fetch(url, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return
    await writeFile(path, Buffer.from(await res.arrayBuffer()))
    changed()
  } catch { /* the page shows the title without it */ }
}

function saveArt(s: Saved) {
  const key = titleKey(s.title)
  mkdirSync(dirOf(key), { recursive: true })
  void saveImage(join(dirOf(key), 'poster.jpg'), s.title.posterPath, 'w500')
  void saveImage(join(dirOf(key), 'backdrop.jpg'), s.title.backdropPath, 'w1280')
  if (s.episode) void saveImage(join(dirOf(s.id), 'still.jpg'), s.episode.stillPath, 'w500')
}

/** SRT (or WebVTT) text as WebVTT. */
function toVtt(text: string): string {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (/^WEBVTT/.test(clean)) return clean + '\n'
  return 'WEBVTT\n\n' + clean.replace(/^(\d+:\d{2}:\d{2}),(\d{3}) --> (\d+:\d{2}:\d{2}),(\d{3})/gm, '$1.$2 --> $3.$4') + '\n'
}

async function saveCaption(id: string, choice: ThirdPartyChoice) {
  try {
    const text = await choice.load()
    if (!/-->/.test(text)) throw new Error('not subtitles')
    await writeFile(captionPath(id), toVtt(text), 'utf8')
    const s = items.get(id)
    if (s?.caption) { s.caption = { ...s.caption, saved: true }; saveNow(); changed() }
    pendingCaptions.delete(id)
  } catch {
    pendingCaptions.set(id, choice)
  }
}

// ── The queue ───────────────────────────────────────────────────────
function pump() {
  for (const s of [...items.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (running.size >= MAX_ACTIVE) break
    if (s.state === 'queued' && !running.has(s.id)) {
      const t = new Transfer(s)
      running.set(s.id, t)
      void t.run().finally(() => { running.delete(s.id); changed(); pump() })
    }
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const t = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

/** Why the viewer stopped a download: paused (it stays), or removed (its files go). */
type StopReason = 'pause' | 'remove'

class Transfer {
  private readonly stop = new AbortController()
  private reason: StopReason | null = null
  private samples: [number, number][] = []
  private link: { url: string; at: number } | null = null
  /** Answers that sent the file from the start although it was asked for the rest (a server ignoring ranges). */
  private restarts = 0

  constructor(private readonly s: Saved) {}

  halt(reason: StopReason) {
    this.reason = reason
    this.stop.abort()
  }

  speed(): number {
    const first = this.samples[0], last = this.samples[this.samples.length - 1]
    if (!first || !last || last[0] - first[0] < 1000) return 0
    return ((last[1] - first[1]) * 1000) / (last[0] - first[0])
  }

  private note(bytes: number) {
    const now = Date.now()
    this.samples.push([now, bytes])
    while (this.samples.length > 2 && now - this.samples[0][0] > SPEED_WINDOW_MS) this.samples.shift()
  }

  private set(state: OfflineState, error?: string) {
    this.s.state = state
    if (error === undefined) delete this.s.error
    else this.s.error = error
    saveNow()
    changed()
  }

  /** Settles when the download has stopped (finished, failed, paused or removed) and its file is closed. */
  finished: Promise<void> = Promise.resolve()

  run(): Promise<void> {
    this.finished = this.loop().catch(err => { if (!this.stop.signal.aborted) this.set('failed', (err as Error).message || 'The download stopped.') })
    return this.finished
  }

  private async loop() {
    const s = this.s
    let failures = 0
    let relinks = 0
    this.set('downloading')
    while (!this.stop.signal.aborted) {
      if (!net.isOnline()) {
        this.set('waiting', 'Waiting for a connection…')
        await sleep(5000, this.stop.signal)
        if (!net.isOnline() || this.stop.signal.aborted) continue
        this.set('downloading')
      }
      const before = s.stream ? s.bytes : fileSize(partPath(s))
      try {
        if (s.stream) { if (await this.saveStream(s.stream)) return; continue }
        if (await this.attempt()) { await this.finish(); return }
      } catch (err) {
        if (this.stop.signal.aborted) break
        if (err instanceof Fatal) { this.set('failed', err.message); return }
        // Too many requests: wait as long as the server asks (10 s at least), then carry on. Not a failure.
        if (err instanceof RateLimited) {
          this.set('waiting', `Server busy · resuming in ${Math.round(err.ms / 1000)} s`)
          await sleep(err.ms, this.stop.signal)
          if (!this.stop.signal.aborted) this.set('downloading')
          continue
        }
        // A request that got some of the file before it dropped: carry on at once.
        if ((s.stream ? s.bytes : fileSize(partPath(s))) > before) { failures = 0; relinks = 0; continue }
        if ((err as { relink?: boolean }).relink) {
          this.link = null
          if (++relinks <= 3) continue
          this.set('failed', 'Real-Debrid no longer has this file. Delete it and download another.')
          return
        }
        const message = (err as Error).message || 'The download stopped.'
        // A dropped connection is waited out; anything else stops the download after a few tries.
        if (net.isOnline() && ++failures >= MAX_FAILURES) { this.set('failed', message); return }
        this.set('waiting', `${message} Trying again…`)
        await sleep(BACKOFF[Math.min(failures, BACKOFF.length - 1)] * 1000, this.stop.signal)
        if (!this.stop.signal.aborted) this.set('downloading')
      }
    }
    if (this.reason === 'pause') { this.samples = []; this.set('paused') }
  }

  /**
   * A stream: every segment it hasn't got yet. True when it is complete; false when the viewer stopped it. The size
   * shown is worked out from the segments so far (or the stream's bandwidth before any has come).
   */
  private async saveStream(recipe: StreamRecipe): Promise<boolean> {
    const s = this.s
    try {
      const result = await downloadStream(streamDir(s.id), () => findStream(recipe), this.stop.signal, p => {
        s.bytes = p.bytes
        s.total = p.done > 0 && p.total > 0 ? Math.max(p.bytes, Math.round((p.bytes * p.total) / p.done)) : p.estimate
        this.note(p.bytes)
        saveSoon()
        changed()
      }, ms => {
        // A 429: the segments wait (10 s at least) and carry on by themselves, with one fewer fetching at once.
        this.set('waiting', `${recipe.server} is busy. Trying again in ${Math.round(ms / 1000)}s`)
        setTimeout(() => { if (s.state === 'waiting' && !this.stop.signal.aborted) this.set('downloading') }, ms)
      })
      if (this.stop.signal.aborted) return false
      writeFileSync(join(streamDir(s.id), 'bytes'), String(result.bytes))
      s.bytes = result.bytes
      s.total = result.bytes
      s.completedAt = Date.now()
      const caption = pendingCaptions.get(s.id)
      if (caption) await saveCaption(s.id, caption)
      this.samples = []
      this.set('done')
      return true
    } catch (err) {
      if (err instanceof StreamError) throw new Fatal(err.message)
      throw err
    }
  }

  /** Asks Torrentio for the same file again, and its link through the tunnel or from Real-Debrid. */
  private async resolve(): Promise<string> {
    const s = this.s
    const conn = connection()
    if (!conn) throw new Fatal('Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download.')
    if (conn.tunnel) await checkTunnel(true)
    const path = titlePath(s.title.imdbId, s.episode?.season, s.episode?.episode)
    if (!path) throw new Fatal('This title has no IMDb id, which Torrentio needs.')
    const files = await cachedFiles(conn, path)
    const same = (f: ListedFile) => !!f.st.url && infoHash(f.st.url) === s.source.hash
    const match = files.find(f => same(f) && f.d.filename === s.source.filename) ?? files.find(same)
    if (!match) throw new Fatal('Real-Debrid no longer has this file. Delete it and download another.')
    return (await resolveLink(conn, match.st.url!, true)).href
  }

  /** One request for the rest of the file. True when the file is complete; false when the viewer stopped it. */
  private async attempt(): Promise<boolean> {
    const s = this.s
    if (!this.link || Date.now() - this.link.at > LINK_AGE_MS) this.link = { url: await this.resolve(), at: Date.now() }
    let have = fileSize(partPath(s))
    if (s.total > 0 && have >= s.total) return true
    const request = new AbortController()
    const abort = () => request.abort()
    this.stop.signal.addEventListener('abort', abort, { once: true })
    let stall: ReturnType<typeof setTimeout> | undefined
    const watch = () => { clearTimeout(stall); stall = setTimeout(() => request.abort(), STALL_MS) }
    try {
      watch()
      const conn = connection()
      const res = await fetch(this.link.url, {
        headers: {
          'User-Agent': DESKTOP_UA, 'X-Vela-Purpose': 'download', ...(have > 0 ? { Range: `bytes=${have}-` } : {}),
          ...(have > 0 && s.validator ? { 'If-Range': s.validator } : {}),
          ...(conn?.tunnel ? { 'X-Vela-Device': deviceHeader() } : {})
        },
        signal: request.signal
      }).catch(err => { throw request.signal.aborted && !this.stop.signal.aborted ? new Error('Real-Debrid stopped sending.') : err })
      if (res.status === 429) { res.body?.cancel().catch(() => {}); throw new RateLimited(retryAfter(res)) }
      if (res.status === 404 || res.status === 410) { res.body?.cancel().catch(() => {}); throw Object.assign(new Error('The link expired.'), { relink: true }) }
      if (res.status === 401 || res.status === 403) {
        const body = await res.json().catch(() => null) as { error?: { message?: unknown } } | null
        const message = typeof body?.error?.message === 'string' ? body.error.message : 'Real-Debrid refused this file.'
        throw new Fatal(message)
      }
      if (res.status === 416) {
        res.body?.cancel().catch(() => {})
        if (s.total > 0 && have >= s.total) return true
        // The file's size now. Only a file that really changed starts again; otherwise the link is asked for again.
        const now = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0)
        if (now > 0 && s.total > 0 && now !== s.total) {
          await writeFile(partPath(s), '')
          s.total = 0
          delete s.validator
          throw new Error('The file on Real-Debrid changed, so it starts again.')
        }
        throw Object.assign(new Error('Real-Debrid refused that part of the file.'), { relink: true })
      }
      if (res.status !== 200 && res.status !== 206) { res.body?.cancel().catch(() => {}); throw new Error(`Real-Debrid returned HTTP ${res.status}.`) }
      let total = 0
      if (res.status === 206) {
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '')
        if (!m || Number(m[1]) !== have) { res.body?.cancel().catch(() => {}); throw new Error('Real-Debrid sent the wrong part of the file.') }
        total = Number(m[3])
      } else {
        if (have > 0 && !s.validator) {
          // Asked for the rest but sent from the start: the server ignored the range. What's on disk is kept; a new
          // link is tried rather than fetching it all again.
          res.body?.cancel().catch(() => {})
          if (++this.restarts > 2) throw new Fatal('Real-Debrid keeps sending this file from the start instead of carrying on. Delete it and download it again.')
          throw Object.assign(new Error('Real-Debrid didn’t carry on from where it stopped.'), { relink: true })
        }
        // The whole file from the start: a first request, or (If-Range) the file changed since, so it starts again.
        have = 0
        total = Number(res.headers.get('content-length')) || 0
      }
      const validator = res.headers.get('etag') ?? res.headers.get('last-modified')
      if (validator && validator !== s.validator && (have === 0 || !s.validator)) { s.validator = validator; saveNow() }
      if (total > 0) {
        if (s.total !== total) { s.total = total; saveNow() }
        await ensureSpace(total - have)
      }
      if (!res.body) throw new Error('Real-Debrid sent nothing.')
      mkdirSync(dirOf(s.id), { recursive: true })
      const file = await open(partPath(s), have > 0 ? 'a' : 'w')
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          watch()
          await file.write(chunk)
          have += chunk.byteLength
          s.bytes = have
          this.note(have)
          saveSoon()
          changed()
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw new Fatal('The disk is full. Free some space, then try again.')
        if (this.stop.signal.aborted) return false
        throw request.signal.aborted ? new Error('Real-Debrid stopped sending.') : err
      } finally {
        await file.close().catch(() => {})
      }
      if (this.stop.signal.aborted) return false
      if (s.total > 0 && have < s.total) throw new Error('The connection dropped.')
      return true
    } finally {
      clearTimeout(stall)
      this.stop.signal.removeEventListener('abort', abort)
    }
  }

  private async finish() {
    const s = this.s
    const size = fileSize(partPath(s))
    if (s.total > 0 && size !== s.total) throw new Fatal('The download didn’t come out the right size. Try again.')
    renameSync(partPath(s), videoPath(s))
    s.bytes = size
    s.total = size
    s.completedAt = Date.now()
    const caption = pendingCaptions.get(s.id)
    if (caption) await saveCaption(s.id, caption)
    this.samples = []
    this.set('done')
  }
}

async function ensureSpace(needed: number) {
  try {
    mkdirSync(root(), { recursive: true })
    const fs = await statfs(root())
    const free = fs.bavail * fs.bsize
    if (free < needed + SPARE_BYTES) throw new Fatal(`Not enough space: this needs ${gb(needed)} and the disk has ${gb(free)} free.`)
  } catch (err) { if (err instanceof Fatal) throw err }
}
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

async function freeBytes(): Promise<number | null> {
  try { mkdirSync(root(), { recursive: true }); const fs = await statfs(root()); return fs.bavail * fs.bsize } catch { return null }
}

/** Through a tunnel: it must be new enough to hand out download links, and the password must be allowed to. */
async function checkTunnel(fatal: boolean) {
  const hello = await tunnelHello()
  const fail = (m: string) => { throw fatal ? new Fatal(m) : new Error(m) }
  if (!hello.offlineDownloads) fail('This Vela Tunnel needs an update before it can download. Install the latest tunnel on the laptop.')
  if (!hello.allowDownloads) fail('This tunnel password can’t download. The tunnel’s owner can allow it in the admin page.')
}

/** The stream a recipe leads to now (its addresses are signed and expire). */
async function findStream(recipe: StreamRecipe): Promise<StreamTarget> {
  try {
    return await findStreamOnce(recipe)
  } catch (err) {
    // A site that says "too many requests" while the stream is being looked up: wait and carry on, like a segment.
    if (/HTTP 429\b/.test((err as Error)?.message ?? '')) throw new RateLimited(10_000)
    throw err
  }
}

async function findStreamOnce(recipe: StreamRecipe): Promise<StreamTarget> {
  if (recipe.kind === 'web') {
    const found = await resolveStreams(recipe.pageUrl)
    const pick = found.find(x => x.name === recipe.name) ?? found[0]
    if (!pick) throw new Error(`${recipe.server} has no stream for this right now.`)
    return { url: pick.url, headers: pick.requestHeaders }
  }
  const found = await animeSite.streams(recipe.base, recipe.episodeIds)
  const same = found.filter(x => !recipe.audio || x.audio === recipe.audio)
  const pick = same.find(x => x.quality === recipe.quality) ?? same[0] ?? found[0]
  if (!pick) throw new Error(`${recipe.server} has no stream for this episode right now.`)
  return { url: pick.url, headers: pick.requestHeaders }
}

// ── Download setup ──────────────────────────────────────────────────
interface Setup { at: number; imdbId: string; files: ListedFile[]; subs: Promise<ThirdPartyCandidates>; captions: Map<string, ThirdPartyChoice[]> }
const setups = new Map<string, Setup>()

/** The files that can be downloaded for a movie or episode (the ones Real-Debrid has), and the free space. */
export async function offlineCandidates(imdbId: unknown, season?: unknown, episode?: unknown): Promise<OfflineSetup> {
  const path = titlePath(imdbId, season, episode)
  if (!path) throw new Error('This title has no IMDb id, which Torrentio needs.')
  const conn = connection()
  if (!conn) throw new Error('Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download.')
  if (conn.tunnel) await checkTunnel(false)
  const files = await cachedFiles(conn, path)
  const s = Number(season), e = Number(episode)
  const tv = season != null && episode != null
  const setup = randomBytes(8).toString('hex')
  for (const [k, v] of setups) if (Date.now() - v.at > 30 * 60_000) setups.delete(k)
  setups.set(setup, {
    at: Date.now(), imdbId: imdbId as string, files, captions: new Map(),
    subs: findThirdParty(tv ? { imdbId: imdbId as string, season: s, episode: e } : { imdbId: imdbId as string }).catch(() => ({ open: [], subdl: [] }))
  })
  return {
    setup,
    sources: files.map((f, i) => ({ id: String(i), name: f.d.label, release: f.d.release, ...(f.d.sizeBytes ? { sizeBytes: f.d.sizeBytes } : {}) })),
    freeBytes: await freeBytes()
  }
}

/** The caption tracks for one of the setup's files, best match first. */
export async function offlineCaptions(setup: unknown, sourceId: unknown): Promise<OfflineCaptionChoice[]> {
  const x = typeof setup === 'string' ? setups.get(setup) : undefined
  const file = x?.files[Number(sourceId)]
  if (!x || !file) return []
  const choices = thirdPartyChoices(await x.subs, file.d.release)
  x.captions.set(String(sourceId), choices)
  return choices.map((c, i) => ({ id: String(i), label: c.label }))
}

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
/** A TMDB picture (`/abc.jpg`), or the full https address the anime catalogue uses. */
const imagePath = (v: unknown) => (typeof v === 'string' && (/^\/[\w.-]{1,100}$/.test(v) || (/^https:\/\/[^\s"'<>]{1,500}$/.test(v))) ? v : null)

function cleanTitle(raw: unknown): OfflineTitle {
  const t = (raw ?? {}) as Record<string, unknown>
  if ((t.type !== 'movie' && t.type !== 'tv') || typeof t.tmdbId !== 'string' || !/^(\d{1,10}|kai:[a-z0-9-]{1,80})$/.test(t.tmdbId)) throw new Error('Invalid title.')
  // The anime catalogue has no IMDb id; Torrentio needs one (checked where it's used).
  if (typeof t.imdbId !== 'string' || !/^(tt\d{5,10})?$/.test(t.imdbId)) throw new Error('Invalid title.')
  return {
    tmdbId: t.tmdbId, type: t.type, title: text(t.title, 300) || 'Untitled', description: text(t.description, 4000), year: text(t.year, 10),
    rating: typeof t.rating === 'number' && Number.isFinite(t.rating) ? t.rating : null,
    posterPath: imagePath(t.posterPath), backdropPath: imagePath(t.backdropPath), genres: text(t.genres, 200), imdbId: t.imdbId
  }
}

function cleanEpisode(raw: unknown): OfflineEpisode {
  const e = (raw ?? {}) as Record<string, unknown>
  const n = (v: unknown, min: number) => (typeof v === 'number' && Number.isInteger(v) && v >= min && v < 10_000 ? v : null)
  const season = n(e.season, 0), episode = n(e.episode, 1)
  if (season === null || episode === null) throw new Error('Invalid episode.')
  return { season, episode, name: text(e.name, 300), overview: text(e.overview, 4000), runtime: n(e.runtime, 1), stillPath: imagePath(e.stillPath) }
}

function addDownload(title: OfflineTitle, episode: OfflineEpisode | undefined, file: ListedFile, caption: ThirdPartyChoice | null, mbps?: number): OfflineDownload {
  const id = idFor(title, episode)
  const existing = items.get(id)
  if (existing && existing.state !== 'failed') throw new Error(existing.state === 'done' ? 'This is already downloaded.' : 'This is already downloading.')
  if (existing) rmSync(dirOf(existing.id), { recursive: true, force: true })
  const hash = infoHash(file.st.url ?? '')
  if (!hash) throw new Error('This file can’t be downloaded.')
  const ext = /^(mkv|mp4|webm|m4v|mov)$/.test(file.d.ext) ? file.d.ext : 'mkv'
  const s: Saved = {
    id, title, ...(episode ? { episode } : {}),
    source: { name: file.d.label, release: file.d.release, hash, filename: file.d.filename, ...(file.d.sizeBytes ? { sizeBytes: file.d.sizeBytes } : {}), ...(mbps && Number.isFinite(mbps) ? { mbps } : {}) },
    caption: caption ? { label: caption.label, saved: false } : null,
    state: 'queued', bytes: 0, total: 0, createdAt: Date.now(), ext
  }
  items.set(id, s)
  mkdirSync(dirOf(id), { recursive: true })
  saveNow()
  saveArt(s)
  if (caption) void saveCaption(id, caption)
  changed()
  pump()
  return view(s)
}

const httpUrl = (v: unknown) => (typeof v === 'string' && /^https?:\/\//.test(v) && v.length < 4000 ? v : null)

function cleanRecipe(raw: unknown): StreamRecipe {
  const r = (raw ?? {}) as Record<string, unknown>
  const server = text(r.server, 80) || 'the server'
  if (r.kind === 'web' && httpUrl(r.pageUrl)) return { kind: 'web', server, pageUrl: httpUrl(r.pageUrl)!, name: text(r.name, 200) }
  if (r.kind === 'anime' && httpUrl(r.base) && typeof r.episodeIds === 'string' && r.episodeIds.length < 2000) {
    return { kind: 'anime', server, base: httpUrl(r.base)!, episodeIds: r.episodeIds,
      ...(r.audio === 'Sub' || r.audio === 'Dub' ? { audio: r.audio } : {}), ...(typeof r.quality === 'string' ? { quality: r.quality.slice(0, 20) } : {}) }
  }
  throw new Error('This server can’t download.')
}

/** A caption track as a loader: its text from the address the player would read (local tracks included). */
const trackLoader = (t: { label: string; url: string }): ThirdPartyChoice => ({
  label: t.label,
  load: async () => {
    const res = await fetch(t.url, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  }
})

/**
 * Starts saving a stream from a server that only streams (VixSrc, an anime site). `caption`: a track to save with it;
 * `subtitles`: the stream's own tracks (anime soft subs), all saved.
 */
export async function offlineStartStream(raw: unknown): Promise<OfflineDownload> {
  load()
  const req = (raw ?? {}) as Record<string, unknown>
  const title = cleanTitle(req.title)
  const episode = title.type === 'tv' ? cleanEpisode(req.episode) : undefined
  const recipe = cleanRecipe(req.recipe)
  const id = idFor(title, episode)
  const existing = items.get(id)
  if (existing && existing.state !== 'failed') throw new Error(existing.state === 'done' ? 'This is already downloaded.' : 'This is already downloading.')
  if (existing) rmSync(dirOf(id), { recursive: true, force: true })
  const track = (v: unknown) => { const t = (v ?? {}) as Record<string, unknown>; const url = httpUrl(t.url); return url ? { label: text(t.label, 120) || 'Subtitles', url } : null }
  const caption = track(req.caption)
  const subtitles = (Array.isArray(req.subtitles) ? req.subtitles : []).slice(0, 12).map(track).filter((t): t is { label: string; url: string } => !!t)
  const name = text(req.name, 200) || recipe.server
  const s: Saved = {
    id, title, ...(episode ? { episode } : {}),
    source: { name: `${recipe.server} · ${name}`, release: '', hash: '', filename: '' },
    caption: caption ? { label: caption.label, saved: false } : null,
    state: 'queued', bytes: 0, total: 0, createdAt: Date.now(), ext: 'm3u8', stream: recipe,
    ...(subtitles.length ? { subtitles: subtitles.map(t => t.label) } : {})
  }
  items.set(id, s)
  mkdirSync(dirOf(id), { recursive: true })
  saveNow()
  saveArt(s)
  if (caption) void saveCaption(id, trackLoader(caption))
  // The stream's own tracks are small: saved now, while their addresses work.
  if (subtitles.length) {
    mkdirSync(join(dirOf(id), 'subs'), { recursive: true })
    void Promise.all(subtitles.map(async (t, i) => {
      try { writeFileSync(join(dirOf(id), 'subs', `${i}.vtt`), toVtt(await trackLoader(t).load()), 'utf8') } catch { /* that track is left out */ }
    }))
  }
  changed()
  pump()
  return view(s)
}

/** Starts downloading the file and caption track chosen on the setup page. */
export async function offlineStart(raw: unknown): Promise<OfflineDownload> {
  load()
  const req = (raw ?? {}) as Partial<OfflineStartRequest>
  const x = typeof req.setup === 'string' ? setups.get(req.setup) : undefined
  if (!x) throw new Error('This list has expired. Open Download again.')
  const file = x.files[Number(req.sourceId)]
  if (!file) throw new Error('Choose a file to download.')
  const title = cleanTitle(req.title)
  if (title.imdbId !== x.imdbId) throw new Error('Invalid title.')
  const episode = title.type === 'tv' ? cleanEpisode(req.episode) : undefined
  if (title.type === 'tv' && !episode) throw new Error('Choose an episode.')
  const caption = req.captionId != null ? x.captions.get(String(req.sourceId))?.[Number(req.captionId)] ?? null : null
  const free = await freeBytes()
  if (file.d.sizeBytes && free !== null && free < file.d.sizeBytes + SPARE_BYTES) throw new Error(`Not enough space: this needs ${gb(file.d.sizeBytes)} and the disk has ${gb(free)} free.`)
  return addDownload(title, episode, file, caption, typeof req.mbps === 'number' ? req.mbps : undefined)
}

/**
 * More episodes of a show that has a download (Manage): each gets the file closest to the one `baseId` has (the same
 * torrent first, for a season pack), and the best-matching caption track when `baseId` has one.
 */
export async function offlineMore(baseId: unknown, episodes: unknown): Promise<{ started: number; missing: string[] }> {
  load()
  const base = typeof baseId === 'string' ? items.get(baseId) : undefined
  if (!base?.episode || !Array.isArray(episodes)) throw new Error('Invalid request.')
  const conn = connection()
  if (!conn) throw new Error('Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download.')
  if (conn.tunnel) await checkTunnel(false)
  let started = 0
  const missing: string[] = []
  for (const raw of episodes.slice(0, 60)) {
    const episode = cleanEpisode(raw)
    const label = `S${episode.season} · E${episode.episode}`
    const existing = items.get(idFor(base.title, episode))
    if (existing && existing.state !== 'failed') continue
    try {
      const files = await cachedFiles(conn, titlePath(base.title.imdbId, episode.season, episode.episode)!)
      const pref = { server: '', name: base.source.name, release: base.source.release }
      const pack = files.find(f => infoHash(f.st.url ?? '') === base.source.hash)
      let best = pack
      if (!best) {
        let score = -1
        for (const f of files) { const sc = sourceSimilarity({ name: f.d.label, release: f.d.release }, pref); if (sc > score) { score = sc; best = f } }
      }
      if (!best) { missing.push(label); continue }
      let caption: ThirdPartyChoice | null = null
      if (base.caption) {
        const subs = await findThirdParty({ imdbId: base.title.imdbId, season: episode.season, episode: episode.episode }).catch(() => null)
        caption = subs ? thirdPartyChoices(subs, best.d.release)[0] ?? null : null
      }
      const mbps = best.d.sizeBytes && episode.runtime ? (best.d.sizeBytes * 8) / (episode.runtime * 60) / 1e6 : undefined
      addDownload(base.title, episode, best, caption, mbps)
      started++
    } catch {
      missing.push(label)
    }
  }
  return { started, missing }
}

// ── Managing ───────────────────────────────────────────────────────
/**
 * Deletes a download's folder. A file still open (being played, or FFmpeg converting it) can't be deleted on Windows:
 * the converter is stopped and it is tried again for a few seconds, and anything left is tidied away at the next start.
 */
async function removeFiles(s: Saved) {
  pendingCaptions.delete(s.id)
  for (let i = 0; i < 12; i++) {
    try { rmSync(dirOf(s.id), { recursive: true, force: true }); return } catch {
      if (i === 0) closeRemux()
      await new Promise(r => setTimeout(r, 400))
    }
  }
}

export async function offlineRemove(id: unknown): Promise<OfflineDownload[]> {
  load()
  const s = typeof id === 'string' ? items.get(id) : undefined
  if (s) {
    items.delete(s.id)
    const t = running.get(s.id)
    // Its file must be closed before it can be deleted (Windows doesn't delete open files).
    if (t) { t.halt('remove'); await t.finished }
    await removeFiles(s)
    // The title's pictures go with its last download.
    const key = titleKey(s.title)
    if (![...items.values()].some(x => titleKey(x.title) === key)) rmSync(dirOf(key), { recursive: true, force: true })
    saveNow()
    changed()
    pump()
  }
  return offlineList()
}

export function offlinePause(id: unknown) {
  const s = typeof id === 'string' ? items.get(id) : undefined
  if (!s || s.state === 'done' || s.state === 'failed' || s.state === 'paused') return
  const t = running.get(s.id)
  if (t) t.halt('pause')
  else { s.state = 'paused'; saveNow(); changed() }
}

/** Carries on with a paused download, or tries a failed one again. */
export function offlineResume(id: unknown) {
  const s = typeof id === 'string' ? items.get(id) : undefined
  if (!s || (s.state !== 'paused' && s.state !== 'failed')) return
  s.state = 'queued'
  delete s.error
  saveNow()
  changed()
  pump()
}

/** Stops every download (Vela is closing); they carry on next time. */
export function stopDownloads() {
  for (const t of running.values()) t.halt('pause')
  for (const s of items.values()) if (s.state === 'downloading' || s.state === 'waiting') s.state = 'queued'
  saveNow()
}

// ── Playing ─────────────────────────────────────────────────────────
const FORMATS: Record<string, OfflinePlayable['format']> = { mkv: 'mkv', webm: 'webm', mp4: 'mp4', m4v: 'mp4', mov: 'mp4' }

/**
 * A finished download for the player: the file itself when Chromium can play it, else a local HLS stream (FFmpeg
 * converts the audio, as for any Torrentio file). Its tracks: the caption saved with it, the file's own ones, and,
 * with a connection, the usual online ones.
 */
export async function offlinePlay(id: unknown): Promise<OfflinePlayable> {
  load()
  const s = typeof id === 'string' ? items.get(id) : undefined
  if (!s || s.state !== 'done') throw new Error('This download isn’t finished yet.')
  const url = videoUrl(s.id, s.ext)
  const file = `offline|${s.id}`
  focusFile(file)
  forgetSubtitles(file)
  const captionLabel = s.caption?.saved ? `${s.caption.label} · Downloaded` : null
  const own = (s.subtitles ?? []).map((label, i) => ({ label, url: subUrl(s.id, i), referer: '', origin: 'file' as const }))
    .filter((_, i) => existsSync(join(dirOf(s.id), 'subs', `${i}.vtt`)))
  // Untimed: the caption saved with the download is served as it was downloaded.
  const savedAsIs = (): ExternalSubtitle[] => [
    ...(captionLabel ? [{ label: captionLabel, url: captionUrl(s.id), referer: '', origin: 'third-party' as const }] : []),
    ...own
  ]
  const online = async (sync?: SyncSource): Promise<ExternalSubtitle[]> => {
    if (!net.isOnline() || !s.title.imdbId) return []
    const q = s.episode ? { imdbId: s.title.imdbId, season: s.episode.season, episode: s.episode.episode } : { imdbId: s.title.imdbId }
    const found = await Promise.race([findThirdParty(q), new Promise<null>(r => setTimeout(() => r(null), 6000))]).catch(() => null)
    return found ? thirdPartyTracks(found, s.source.release, file, sync).catch(() => []) : []
  }
  // A saved stream plays as HLS from its folder; its own subtitle renditions come with it.
  if (s.stream) return { url: streamUrl(s.id), format: 'hls', subtitles: [...savedAsIs(), ...await online()] }
  const format = FORMATS[s.ext] ?? 'mkv'
  if (!ffmpegDir()) return { url, format, subtitles: [...savedAsIs(), ...await online()] }
  const plan = planPlayback(await probe(url))
  // Third-party captions are lined up with the file when turned on. It's on this computer, so every minute of its sound
  // can be heard at once, with no connection.
  const sync: SyncSource = { file, url, plan, local: true, ...(plan.direct ? {} : { ownLines: (n: number) => remuxedLines(file, n) }) }
  const caption = s.caption?.saved ? fileFor(s.id, 'caption') : null
  const saved: ExternalSubtitle[] = [
    ...(captionLabel && caption
      ? [{ label: captionLabel, url: await remoteSubtitle(file, () => readFile(caption, 'utf8'), trackSync(sync, captionLabel)), referer: '', origin: 'third-party' as const }]
      : []),
    ...own
  ]
  const [embedded, extra] = await Promise.all([embeddedSubtitles(file, url, plan).catch(() => []), online(sync)])
  const subtitles = [...saved, ...embedded, ...extra]
  if (plan.direct) return { url, format: /webm/.test(plan.container) ? 'webm' : /matroska/.test(plan.container) ? 'mkv' : 'mp4', subtitles }
  return { url: await openRemux(file, url, plan), format: 'hls', subtitles }
}
