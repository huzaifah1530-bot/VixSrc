// Local file cache: each byte of a remote file is downloaded once and shared
// by every part of the app that reads it — ffprobe, the keyframe index,
// FFmpeg's remux runs and subtitle reads, the segment scanner, and Chromium
// when it plays a file directly. They all read http://127.0.0.1 instead of the
// tunnel / Real-Debrid.
//
// The desktop counterpart of iOS's RangeReader, as a local HTTP server because
// FFmpeg runs as its own program here:
//   - Requests upstream always have an end (2–16 MB) and follow what local
//     readers actually take, plus 8 MB ahead of each one. FFmpeg's own client
//     asks for `bytes=N-` on every seek; to the cache that costs nothing.
//   - A block in flight is waited for, never fetched twice.
//   - Blocks are kept on disk (64 MB pack files, so NTFS never zero-fills
//     gigabytes for one write far into a file) up to a cap, then the packs
//     farthest from where anyone is reading go first. The first and last packs
//     (headers, index) stay.
//   - A file is known by its identity (info hash + name), not its link, so a
//     reload that hands out a new tunnel link keeps what was downloaded.
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { open, statfs, unlink, type FileHandle } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_UA } from '../http'
import { mediaLog } from './log'

/** Unit of fetching, storing and serving. */
export const BLOCK = 256 * 1024
/** Blocks in one pack file on disk (64 MB); also the unit of eviction. */
const PACK_BLOCKS = 256
/** Fetched ahead of each reader's position (8 MB). */
const AHEAD_BLOCKS = 32
/** The opening request (2 MB): headers and the start of the file. */
const MIN_RUN = 8
/** A request ahead of a steady reader waits until it can ask for this much (4 MB). */
const STEADY_RUN = 16
/** …and at most this much (16 MB). */
const MAX_RUN = 64
const MAX_FLIGHTS = 4
/** A request that sends nothing for this long is dropped and asked again. */
const STALL_MS = 10_000
const TRIES = 3
/** Recent blocks also kept in memory, so readers close together don't touch the disk (16 MB). */
const MEMORY_BLOCKS = 64

export interface CacheOptions {
  /** Where pack files go. */
  root?: string
  /** Most bytes on disk across every file. */
  capBytes?: number
  /** Disk space always left free. */
  minFreeBytes?: number
}

const settings = {
  root: join(tmpdir(), 'vela-cache'),
  capBytes: 16 * 1024 ** 3,
  minFreeBytes: 5 * 1024 ** 3
}

export function configureCache(o: CacheOptions) {
  if (o.root) settings.root = o.root
  if (o.capBytes !== undefined) settings.capBytes = o.capBytes
  if (o.minFreeBytes !== undefined) settings.minFreeBytes = o.minFreeBytes
}

class UpstreamError extends Error {
  constructor(message: string, readonly expired = false) { super(message) }
}

interface Flight {
  first: number
  /** Exclusive. */
  end: number
  /** Next block this request completes. */
  next: number
  chunks: Buffer[]
  length: number
  lastData: number
  controller: AbortController
  cancelled: boolean
}

interface Reader {
  /** Block being served. */
  pos: number
  /** Last block the request asked for: nothing past it is fetched ahead for this reader. */
  end: number
  purpose: string
  /** Blocks served so far. Read-ahead grows with it, so a quick look (a probe, FFmpeg reading a header
   *  before it jumps elsewhere) doesn't start requests that would only be cancelled. */
  served: number
}

/** How far ahead of a reader blocks are fetched: 1 MB at first, 8 MB after it has taken 2 MB. */
const ahead = (r: Reader) => Math.min(AHEAD_BLOCKS, 4 + r.served * 4)

interface Waiter { resolve: (b: Buffer) => void; reject: (e: Error) => void }

export interface CacheStats {
  requests: number
  fetchedBytes: number
  /** Bytes fetched again after they had already been fetched once (should stay 0 under the cap). */
  refetchedBytes: number
  servedBytes: Record<string, number>
  storedBytes: number
}

class CachedFile {
  readonly id = randomBytes(9).toString('base64url')
  readonly dir: string
  size = -1
  /** The upstream ignores byte ranges: requests are passed through as they are. */
  passthrough = false
  disposed = false
  private present = new Uint8Array(0)
  private everFetched = new Uint8Array(0)
  private packs = new Map<number, { fd: Promise<FileHandle>; length: number }>()
  private flights = new Set<Flight>()
  private waiters = new Map<number, Set<Waiter>>()
  private memory = new Map<number, Buffer>()
  /** Blocks on their way to disk; still served from here so they're never fetched twice. */
  private writing = new Map<number, Buffer>()
  private readers = new Set<Reader>()
  private tries = new Map<number, number>()
  private ready: Promise<void>
  private readyResolve!: () => void
  private readyReject!: (e: Error) => void
  private stallTimer: ReturnType<typeof setInterval>
  readonly stats: CacheStats = { requests: 0, fetchedBytes: 0, refetchedBytes: 0, servedBytes: {}, storedBytes: 0 }

  constructor(readonly key: string, public url: string, readonly name: string) {
    this.dir = join(settings.root, this.id)
    mkdirSync(this.dir, { recursive: true })
    this.ready = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject })
    this.ready.catch(() => {})
    this.stallTimer = setInterval(() => this.dropStalled(), 2000)
    this.startFlight(0, MIN_RUN, 'open')
  }

  /** Resolves once the file's size is known (the first answer). */
  whenReady() { return this.ready }

  get blocks() { return this.size > 0 ? Math.ceil(this.size / BLOCK) : 0 }
  private get lastBlock() { return this.size > 0 ? this.blocks - 1 : Number.MAX_SAFE_INTEGER }
  private blockLength(n: number) { return n === this.lastBlock ? this.size - n * BLOCK : BLOCK }

  /** A new link for the same file (after a reload). Requests from now on use it. */
  setUrl(url: string) {
    if (url !== this.url) mediaLog('cache.link', { file: this.name, id: this.id })
    this.url = url
  }

  // ── Readers ──────────────────────────────────────────────────────────

  addReader(pos: number, end: number, purpose: string): Reader {
    const r = { pos, end, purpose, served: 0 }
    this.readers.add(r)
    return r
  }

  removeReader(r: Reader) {
    // Requests running ahead of it finish: they are at most a few MB, the
    // blocks are kept, and stopping one throws away what's already on its way.
    this.readers.delete(r)
  }

  /** The block's bytes, from memory, disk or upstream. Keeps the reader's window fetched. */
  async block(n: number, reader: Reader): Promise<Buffer> {
    if (this.disposed) throw new Error('closed')
    reader.pos = n
    const hot = this.memory.get(n) ?? this.writing.get(n)
    let buf: Buffer | null = hot ?? null
    if (!buf && this.present[n]) buf = await this.readStored(n)
    if (!buf) {
      buf = await new Promise<Buffer>((resolve, reject) => {
        // It may have arrived while the disk was being read.
        const arrived = this.memory.get(n) ?? this.writing.get(n)
        if (arrived) { resolve(arrived); return }
        const set = this.waiters.get(n) ?? new Set()
        set.add({ resolve, reject })
        this.waiters.set(n, set)
        this.ensure(n)
      })
    }
    reader.served++
    this.topUp(reader)
    return buf
  }

  private async readStored(n: number): Promise<Buffer | null> {
    const pack = this.packs.get(Math.floor(n / PACK_BLOCKS))
    if (!pack) return null
    try {
      const fd = await pack.fd
      const length = this.blockLength(n)
      const buf = Buffer.allocUnsafe(length)
      const { bytesRead } = await fd.read(buf, 0, length, (n % PACK_BLOCKS) * BLOCK)
      if (bytesRead !== length) return null
      this.remember(n, buf)
      return buf
    } catch {
      return null // evicted meanwhile: fetched again
    }
  }

  private remember(n: number, buf: Buffer) {
    this.memory.delete(n)
    this.memory.set(n, buf)
    while (this.memory.size > MEMORY_BLOCKS) this.memory.delete(this.memory.keys().next().value!)
  }

  // ── Fetching ─────────────────────────────────────────────────────────

  private covered(n: number) {
    for (const f of this.flights) if (!f.cancelled && f.next <= n && n < f.end) return true
    return false
  }

  private have(n: number) { return !!this.present[n] || this.memory.has(n) || this.writing.has(n) }

  /** Someone is waiting on block `n`: make sure a request will deliver it. */
  private ensure(n: number) {
    if (this.covered(n) || this.size < 0 && n < MIN_RUN) return
    if (this.live().length >= MAX_FLIGHTS) this.cancelFarthest()
    let end = n + 1
    const limit = Math.min(this.lastBlock + 1, n + MAX_RUN)
    // Run on while the blocks are missing and someone is waiting on or reading towards them.
    const horizon = Math.max(n + 1, ...[...this.readers].filter(r => r.pos <= n && n <= r.end).map(r => Math.min(r.pos + ahead(r), r.end + 1)))
    while (end < limit && end < horizon && !this.have(end) && !this.covered(end)) end++
    this.startFlight(n, end, 'wait')
  }

  /** Keeps the blocks just ahead of a reader fetched, in requests of at least 2 MB (or at once when close). */
  private topUp(r: Reader) {
    if (this.size < 0 || this.passthrough || this.disposed) return
    const windowEnd = Math.min(this.lastBlock, r.pos + ahead(r), r.end)
    let first = r.pos
    while (first <= windowEnd && (this.have(first) || this.covered(first))) first++
    if (first > windowEnd) return
    let run = first
    while (run <= windowEnd && !this.have(run) && !this.covered(run) && run - first < MAX_RUN) run++
    // Small requests only when the reader is about to need the block, or the run ends where the file or
    // the reader's request does; otherwise wait until a full-sized one can go.
    const clipped = windowEnd < r.pos + ahead(r)
    if (first - r.pos <= 2 || run - first >= Math.min(STEADY_RUN, ahead(r) / 2) || (clipped && run > windowEnd)) {
      if (this.live().length >= MAX_FLIGHTS) return
      this.startFlight(first, run, r.purpose)
    }
  }

  private live() { return [...this.flights].filter(f => !f.cancelled) }

  private distance(block: number) {
    let best = Number.MAX_SAFE_INTEGER
    for (const r of this.readers) best = Math.min(best, block >= r.pos ? block - r.pos : (r.pos - block) * 2)
    for (const n of this.waiters.keys()) best = Math.min(best, Math.abs(block - n))
    return best
  }

  /**
   * Makes room for a request someone is waiting on (a seek): the request
   * farthest from every reader ends after the block it is in the middle of,
   * so nothing it already received is thrown away.
   */
  private cancelFarthest() {
    const far = this.live().filter(f => f.end - f.next > 1).sort((a, b) => this.distance(b.next) - this.distance(a.next))[0]
    if (!far) return
    mediaLog('cache.shorten', { file: this.name, blocks: `${far.next + 1}-${far.end - 1}` })
    far.end = far.next + 1
  }

  private cancel(f: Flight, why?: string) {
    if (f.cancelled) return
    f.cancelled = true
    f.controller.abort()
    if (why && f.next < f.end) mediaLog('cache.cancel', { file: this.name, why, blocks: `${f.next}-${f.end - 1}`, partial: f.length })
  }

  private dropStalled() {
    const now = Date.now()
    for (const f of this.live()) if (now - f.lastData > STALL_MS) { mediaLog('cache.stall', { file: this.name, block: f.next }); this.cancel(f, 'stalled'); this.retry(f) }
  }

  private startFlight(first: number, end: number, why: string) {
    if (this.disposed) return
    const f: Flight = { first, end, next: first, chunks: [], length: 0, lastData: Date.now(), controller: new AbortController(), cancelled: false }
    this.flights.add(f)
    this.stats.requests++
    const from = first * BLOCK
    const to = (this.size > 0 ? Math.min(end * BLOCK, this.size) : end * BLOCK) - 1
    const purposes = [...new Set([...this.readers].map(r => r.purpose))].join(',') || why
    this.run(f, from, to, `cache blocks=${first}-${end - 1} for=${purposes}`).then(
      () => {
        this.flights.delete(f)
        // The answer ended early: ask again for the rest if anyone needs it.
        if (!f.cancelled && !this.disposed && f.next < f.end) this.retry(f)
      },
      err => {
        this.flights.delete(f)
        if (f.cancelled || this.disposed) return
        mediaLog('cache.error', { file: this.name, blocks: `${f.next}-${f.end - 1}`, error: (err as Error).message })
        if (err instanceof UpstreamError && (err.expired || this.size < 0)) { this.fail(err); return }
        this.retry(f)
      })
  }

  /** After a failed or stalled request: anyone still waiting gets another request, up to TRIES. */
  private retry(f: Flight) {
    const n = f.next
    if (n >= f.end) return
    const tries = (this.tries.get(n) ?? 0) + 1
    this.tries.set(n, tries)
    if (tries >= TRIES) {
      for (let b = f.next; b < f.end; b++) this.rejectWaiters(b, new Error('The file stopped arriving.'))
      return
    }
    for (let b = f.next; b < f.end; b++) if (this.waiters.has(b)) { this.ensure(b); break }
  }

  private async run(f: Flight, from: number, to: number, purpose: string) {
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${from}-${to}`, 'User-Agent': DESKTOP_UA, 'Accept-Encoding': 'identity', 'X-Vela-Purpose': purpose },
      signal: f.controller.signal
    })
    if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
      res.body?.cancel().catch(() => {})
      throw new UpstreamError(`HTTP ${res.status}`, true)
    }
    if (res.status === 200 && from === 0 && this.size < 0) {
      // No byte ranges: the cache can't help; requests go straight through.
      res.body?.cancel().catch(() => {})
      this.passthrough = true
      this.size = Number(res.headers.get('content-length')) || 0
      mediaLog('cache.passthrough', { file: this.name, reason: 'the server ignores byte ranges' })
      this.readyResolve()
      for (const n of [...this.waiters.keys()]) this.rejectWaiters(n, new Error('passthrough'))
      return
    }
    if (res.status !== 206) { res.body?.cancel().catch(() => {}); throw new UpstreamError(`HTTP ${res.status}`) }
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1])
    if (!(total > 0)) { res.body?.cancel().catch(() => {}); throw new UpstreamError('no file size in Content-Range') }
    if (this.size < 0) this.learnSize(total)
    else if (total !== this.size) {
      // A different file behind the same identity: start over.
      mediaLog('cache.reset', { file: this.name, was: this.size, now: total })
      this.reset(total)
      res.body?.cancel().catch(() => {})
      return
    }
    f.end = Math.min(f.end, this.blocks)
    if (!res.body) throw new UpstreamError('empty answer')
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (f.cancelled || this.disposed) return
      f.lastData = Date.now()
      this.stats.fetchedBytes += chunk.byteLength
      f.chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      f.length += chunk.byteLength
      while (f.next < f.end && f.length >= this.blockLength(f.next)) {
        const need = this.blockLength(f.next)
        const all = f.chunks.length === 1 ? f.chunks[0] : Buffer.concat(f.chunks, f.length)
        const block = Buffer.from(all.subarray(0, need))
        const rest = all.subarray(need)
        f.chunks = rest.length ? [rest] : []
        f.length = rest.length
        this.deliver(f.next, block)
        f.next++
      }
      // Shortened to make room for another request: stop here.
      if (f.next >= f.end) { f.cancelled = true; f.controller.abort(); return }
    }
  }

  private learnSize(total: number) {
    this.size = total
    this.present = new Uint8Array(this.blocks)
    this.everFetched = new Uint8Array(this.blocks)
    this.readyResolve()
  }

  private reset(total: number) {
    for (const f of this.live()) this.cancel(f)
    this.memory.clear()
    for (const n of [...this.packs.keys()]) this.dropPack(n)
    this.learnSize(total)
    for (const n of [...this.waiters.keys()]) this.ensure(n)
  }

  private deliver(n: number, block: Buffer) {
    if (this.everFetched[n]) this.stats.refetchedBytes += block.length
    this.everFetched[n] = 1
    this.tries.delete(n)
    this.remember(n, block)
    const w = this.waiters.get(n)
    if (w) { this.waiters.delete(n); for (const x of w) x.resolve(block) }
    void this.store(n, block)
  }

  private rejectWaiters(n: number, e: Error) {
    const w = this.waiters.get(n)
    if (!w) return
    this.waiters.delete(n)
    for (const x of w) x.reject(e)
  }

  private fail(e: Error) {
    this.readyReject(e)
    for (const n of [...this.waiters.keys()]) this.rejectWaiters(n, e)
  }

  // ── Disk ─────────────────────────────────────────────────────────────

  private async store(n: number, block: Buffer) {
    this.writing.set(n, block)
    try {
      const p = Math.floor(n / PACK_BLOCKS)
      const end = (n % PACK_BLOCKS) * BLOCK + block.length
      let pack = this.packs.get(p)
      const growth = Math.max(0, end - (pack?.length ?? 0))
      if (growth > 0 && !(await room(growth, this))) return // memory only
      if (this.disposed) return
      pack = this.packs.get(p)
      if (!pack) {
        pack = { fd: open(join(this.dir, `${p}.bin`), 'w+'), length: 0 }
        this.packs.set(p, pack)
      }
      const added = Math.max(0, end - pack.length)
      pack.length += added
      this.stats.storedBytes += added
      const fd = await pack.fd
      await fd.write(block, 0, block.length, (n % PACK_BLOCKS) * BLOCK)
      if (this.packs.get(p) === pack && !this.disposed) this.present[n] = 1
    } catch {
      /* disk full or evicted: memory only */
    } finally {
      this.writing.delete(n)
    }
  }

  /** Packs that could go to make room, with how far each is from where anyone is reading. */
  evictable(): { file: CachedFile; pack: number; distance: number }[] {
    const lastPack = Math.floor(this.lastBlock / PACK_BLOCKS)
    const out: { file: CachedFile; pack: number; distance: number }[] = []
    for (const p of this.packs.keys()) {
      if (p === 0 || p === lastPack) continue
      const first = p * PACK_BLOCKS, end = first + PACK_BLOCKS
      if (this.live().some(f => f.next < end && f.end > first)) continue
      const d = Math.min(this.distance(first), this.distance(end - 1))
      out.push({ file: this, pack: p, distance: d })
    }
    return out
  }

  dropPack(p: number) {
    const pack = this.packs.get(p)
    if (!pack) return
    this.packs.delete(p)
    this.stats.storedBytes -= pack.length
    for (let b = p * PACK_BLOCKS; b < Math.min((p + 1) * PACK_BLOCKS, this.present.length); b++) this.present[b] = 0
    void pack.fd.then(fd => fd.close()).catch(() => {}).then(() => unlink(join(this.dir, `${p}.bin`)).catch(() => {}))
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.stallTimer)
    for (const f of this.flights) this.cancel(f)
    this.fail(new Error('closed'))
    const fetched = this.stats.fetchedBytes
    mediaLog('cache.close', {
      file: this.name, size: this.size, requests: this.stats.requests, fetchedMB: +(fetched / 1048576).toFixed(1),
      refetchedMB: +(this.stats.refetchedBytes / 1048576).toFixed(1),
      served: Object.fromEntries(Object.entries(this.stats.servedBytes).map(([k, v]) => [k, +(v / 1048576).toFixed(1)]))
    })
    const handles = [...this.packs.values()].map(p => p.fd.then(fd => fd.close()).catch(() => {}))
    this.packs.clear()
    this.memory.clear()
    void Promise.all(handles).then(() => rmSync(this.dir, { recursive: true, force: true }))
  }
}

// ── Space ────────────────────────────────────────────────────────────

const files = new Map<string, CachedFile>()
let freeBytes = Number.MAX_SAFE_INTEGER
let freeCheckedAt = 0

async function diskFree(): Promise<number> {
  if (Date.now() - freeCheckedAt > 5000) {
    freeCheckedAt = Date.now()
    try { const s = await statfs(settings.root); freeBytes = s.bavail * s.bsize } catch { /* keep the last answer */ }
  }
  return freeBytes
}

/** Whether `bytes` more may go on disk, making room by dropping far-away packs if needed. */
async function room(bytes: number, asking: CachedFile): Promise<boolean> {
  const used = () => [...files.values()].reduce((sum, f) => sum + f.stats.storedBytes, 0)
  const free = await diskFree()
  const over = () => Math.max(used() + bytes - settings.capBytes, settings.minFreeBytes - (free - bytes))
  if (over() <= 0) return true
  const candidates = [...files.values()].flatMap(f => f.evictable())
    // Other files' packs go before this file's; then the farthest first.
    .sort((a, b) => Number(a.file === asking) - Number(b.file === asking) || b.distance - a.distance)
  for (const c of candidates) {
    if (over() <= 0) break
    mediaLog('cache.evict', { file: c.file.name, pack: c.pack })
    c.file.dropPack(c.pack)
  }
  return over() <= 0
}

// ── Local server ─────────────────────────────────────────────────────

const secret = randomBytes(18).toString('base64url')
let server: Server | null = null
let starting: Promise<void> | null = null
let port = 0

const TYPES: Record<string, string> = { mkv: 'video/x-matroska', webm: 'video/webm', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo', ts: 'video/mp2t' }

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'bad' {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)/.exec(header.trim())
  if (!m || (!m[1] && !m[2])) return 'bad'
  if (!m[1]) {
    const n = Number(m[2])
    return n > 0 ? { start: Math.max(0, size - n), end: size - 1 } : 'bad'
  }
  const start = Number(m[1])
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return start < size && start <= end ? { start, end } : 'bad'
}

/** Waits until `res` takes more data or closes. */
function drained(res: ServerResponse): Promise<void> {
  return new Promise(resolve => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve() }
    res.on('drain', done)
    res.on('close', done)
  })
}

async function passThrough(file: CachedFile, req: IncomingMessage, res: ServerResponse) {
  const controller = new AbortController()
  res.on('close', () => controller.abort())
  const headers: Record<string, string> = { 'User-Agent': DESKTOP_UA, 'X-Vela-Purpose': 'cache passthrough' }
  if (req.headers.range) headers.Range = String(req.headers.range)
  try {
    const up = await fetch(file.url, { headers, signal: controller.signal })
    const out: Record<string, string> = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const v = up.headers.get(h); if (v) out[h] = v }
    res.writeHead(up.status, out)
    if (req.method === 'HEAD' || !up.body) { res.end(); up.body?.cancel().catch(() => {}); return }
    for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
      if (!res.write(chunk)) await drained(res)
      if (res.destroyed) break
    }
    res.end()
  } catch {
    if (!res.headersSent) res.writeHead(502)
    res.destroy()
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Access-Control-Expose-Headers', 'content-length, content-range, accept-ranges')
  res.setHeader('Cache-Control', 'no-store')
  // Only this app's own requests: right host (no DNS rebinding) and the secret path.
  if (req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return }
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
  const m = /^\/([\w-]+)\/f\/([\w-]+)(?:\/[^?]*)?(?:\?for=([\w-]{1,24}))?$/.exec(req.url ?? '')
  const file = m && m[1] === secret ? [...files.values()].find(f => f.id === m[2]) : undefined
  if (!m || !file || file.disposed) { res.writeHead(404).end(); return }
  const purpose = m[3] ?? 'other'
  try { await file.whenReady() } catch { res.writeHead(502).end(); return }
  if (file.passthrough) { await passThrough(file, req, res); return }

  const size = file.size
  const range = parseRange(req.headers.range, size)
  if (range === 'bad') { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return }
  const { start, end } = range ?? { start: 0, end: size - 1 }
  const ext = /\.([a-z0-9]{2,4})$/i.exec(file.name)?.[1]?.toLowerCase() ?? ''
  res.writeHead(range ? 206 : 200, {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
  })
  if (req.method === 'HEAD') { res.end(); return }

  let closed = false
  res.on('close', () => { closed = true })
  const reader = file.addReader(Math.floor(start / BLOCK), Math.floor(end / BLOCK), purpose)
  try {
    for (let n = Math.floor(start / BLOCK); n <= Math.floor(end / BLOCK) && !closed; n++) {
      const block = await file.block(n, reader)
      const from = n === Math.floor(start / BLOCK) ? start - n * BLOCK : 0
      const to = n === Math.floor(end / BLOCK) ? end - n * BLOCK + 1 : block.length
      const piece = block.subarray(from, to)
      file.stats.servedBytes[purpose] = (file.stats.servedBytes[purpose] ?? 0) + piece.length
      if (closed) break
      if (!res.write(piece)) await drained(res)
    }
    if (!closed) res.end()
  } catch {
    res.destroy()
  } finally {
    file.removeReader(reader)
  }
}

async function ensureServer(): Promise<void> {
  if (server) return
  starting ??= (async () => {
    rmSync(settings.root, { recursive: true, force: true })
    mkdirSync(settings.root, { recursive: true })
    const s = createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() }) })
    await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve()) })
    port = (s.address() as AddressInfo).port
    server = s
  })()
  try { await starting } finally { starting = null }
}

/** A file in the cache, and its local address for one part of the app. */
export interface CacheHandle {
  key: string
  size: number
  url: (purpose: string) => string
}

/**
 * Opens (or reuses) the cache for a remote file. `key` is the file's
 * identity: the same file behind a new link keeps what was downloaded.
 * Rejects when the file can't be reached.
 */
export async function openCached(url: string, key: string, name: string): Promise<CacheHandle> {
  await ensureServer()
  let file = files.get(key)
  if (file && !file.disposed) file.setUrl(url)
  else {
    file = new CachedFile(key, url, name)
    files.set(key, file)
    mediaLog('cache.open', { file: name, id: file.id })
  }
  try {
    await file.whenReady()
  } catch (err) {
    file.dispose()
    files.delete(key)
    throw err
  }
  const f = file
  const path = `/${secret}/f/${f.id}/${encodeURIComponent(name.replace(/[^\w.\- ]+/g, '_'))}`
  return { key, size: f.size, url: purpose => `http://127.0.0.1:${port}${path}?for=${purpose.replace(/[^\w-]/g, '').slice(0, 24) || 'other'}` }
}

/** Whether `url` is a cache address, and if so the same address for another part of the app. */
export function cacheUrlFor(url: string, purpose: string): string | null {
  if (!port || !url.startsWith(`http://127.0.0.1:${port}/${secret}/f/`)) return null
  return url.replace(/\?for=[\w-]*$/, '') + `?for=${purpose}`
}

/** Drops every cached file except `keep` (another title, or the player closed). */
export function releaseCached(keep?: string) {
  for (const [key, f] of files) if (key !== keep) { f.dispose(); files.delete(key) }
}

/** Numbers for one cached file (tests and the log). */
export function cacheStats(key: string): CacheStats | null {
  return files.get(key)?.stats ?? null
}

export function stopCache() {
  releaseCached()
  server?.close()
  server?.closeAllConnections()
  server = null
}
