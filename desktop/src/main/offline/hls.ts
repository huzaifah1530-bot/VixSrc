// Downloads for servers that only stream (VixSrc, the anime servers): neither has a download link, so the stream the
// player would play is saved instead. Not by playing it: every segment of its HLS playlist is fetched straight away (a
// few at a time, with the headers the stream needs), which is much faster than real time and makes no sound or
// picture. The playlists are written with local names (shared/resumeHls.ts, as the resume cache does), so the
// folder plays as it is: http://127.0.0.1/<secret>/h/<id>/m.m3u8.
//
// The names only depend on where a file sits in its playlist, so when the stream's signed addresses expire halfway,
// the stream is found again and the download carries on with the files it hasn't got.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { open, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { MASTER_NAME, attribute, parsePlaylist, reduceMaster, type HlsRef } from '@shared/resumeHls'

/** The stream to save: its address and the headers it needs. */
export interface StreamTarget { url: string; headers: Record<string, string> }

/** Files fetched at once. */
const PARALLEL = 4
const FETCH_TIMEOUT_MS = 30_000

export class ExpiredError extends Error {}
export class StreamError extends Error {}

interface Plan {
  /** Every file to fetch, by local name. */
  files: HlsRef[]
  /** Seconds of video, and an estimate of the size from the variant's bandwidth. */
  seconds: number
  estimate: number
}

const hasFile = (path: string) => { try { return statSync(path).size > 0 } catch { return false } }

async function fetchText(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) })
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) throw new ExpiredError(`The stream answered HTTP ${res.status}.`)
  if (!res.ok) throw new Error(`The stream answered HTTP ${res.status}.`)
  return res.text()
}

/**
 * Reads the stream's playlists and writes them, with local names, into `folder`: the master (only the variant kept,
 * with its sound and subtitle renditions) and each media playlist. Returns every file still to fetch.
 */
export async function planStream(target: StreamTarget, folder: string, signal: AbortSignal): Promise<Plan> {
  mkdirSync(folder, { recursive: true })
  const top = parsePlaylist(await fetchText(target.url, target.headers, signal), target.url, MASTER_NAME)
  if (top.unsupported) throw new StreamError(`This stream can’t be downloaded (${top.unsupported}).`)
  const media: { name: string; url: string }[] = []
  let bandwidth = 0
  if (top.isMaster) {
    // The best variant: the most bandwidth, then the biggest picture.
    const variants = top.refs.filter(r => r.kind === 'playlist' && r.name.startsWith('v'))
    const score = (name: string) => { const [bw, res] = (top.variantInfo[name] ?? '').split('|'); const [w] = (res ?? '').split('x'); return Number(bw || 0) + Number(w || 0) }
    const best = variants.sort((a, b) => score(b.name) - score(a.name))[0]
    if (!best) throw new StreamError('This stream has nothing to download.')
    bandwidth = Number((top.variantInfo[best.name] ?? '').split('|')[0] || 0)
    // The renditions that variant uses: its sound group and its subtitle group.
    const lines = top.text.split('\n')
    const at = lines.findIndex((l, i) => l === best.name && lines[i - 1]?.startsWith('#EXT-X-STREAM-INF'))
    const info = at > 0 ? lines[at - 1] : ''
    const groups = [attribute('AUDIO', info), attribute('SUBTITLES', info)].filter((g): g is string => !!g)
    const keep = new Set([best.name])
    for (const l of lines) {
      if (!l.startsWith('#EXT-X-MEDIA:')) continue
      const uri = attribute('URI', l), group = attribute('GROUP-ID', l)
      if (uri && group && groups.includes(group)) keep.add(uri)
    }
    for (const r of top.refs) if (keep.has(r.name)) media.push({ name: r.name, url: r.url })
    writeFileSync(join(folder, MASTER_NAME), reduceMaster(top.text, best.name, n => keep.has(n)))
  } else {
    media.push({ name: MASTER_NAME, url: target.url })
  }
  const files: HlsRef[] = []
  let seconds = 0
  for (const m of media) {
    const parsed = m.name === MASTER_NAME && !top.isMaster ? top : parsePlaylist(await fetchText(m.url, target.headers, signal), m.url, m.name)
    if (parsed.unsupported) throw new StreamError(`This stream can’t be downloaded (${parsed.unsupported}).`)
    if (!parsed.isComplete) throw new StreamError('This is a live stream, which can’t be downloaded.')
    writeFileSync(join(folder, m.name), parsed.text)
    files.push(...parsed.refs)
    // The video's length: the longest playlist (the picture; sound and subtitles run as long).
    seconds = Math.max(seconds, parsed.durations.reduce((a, b) => a + b, 0))
  }
  return { files, seconds, estimate: bandwidth > 0 ? Math.round((bandwidth / 8) * seconds) : 0 }
}

export interface HlsProgress { done: number; total: number; bytes: number; estimate: number; seconds: number }

/**
 * Fetches every file of the stream into `folder` that isn't there yet. `resolve` finds the stream again (its addresses
 * expire); it is asked once at the start and again whenever the host refuses an old address.
 */
export async function downloadStream(folder: string, resolve: () => Promise<StreamTarget>, signal: AbortSignal,
  progress: (p: HlsProgress) => void): Promise<HlsProgress> {
  let relinks = 0
  for (;;) {
    const target = await resolve()
    const plan = await planStream(target, folder, signal)
    const total = plan.files.length
    let bytes = 0
    let done = 0
    const left: HlsRef[] = []
    for (const f of plan.files) {
      const path = join(folder, f.name)
      if (hasFile(path)) { done++; bytes += statSync(path).size } else { left.push(f); bytes += sizeOf(path + '.part') }
    }
    const report = () => progress({ done, total, bytes, estimate: plan.estimate, seconds: plan.seconds })
    report()
    let expired = false
    const worker = async () => {
      for (let f = left.shift(); f && !expired && !signal.aborted; f = left.shift()) {
        const path = join(folder, f.name)
        const size = await fetchFile(f.url, path, target.headers, signal, n => { bytes += n; report() }).catch(err => {
          if (err instanceof ExpiredError) { expired = true; return null }
          throw err
        })
        if (size === null || signal.aborted) return
        done++
        report()
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
    if (signal.aborted) return { done, total, bytes, estimate: plan.estimate, seconds: plan.seconds }
    if (!expired) {
      writeFileSync(join(folder, 'complete'), String(Date.now()))
      return { done, total, bytes, estimate: plan.estimate, seconds: plan.seconds }
    }
    // The addresses expired: find the stream again and carry on with what's missing.
    if (++relinks > 5) throw new StreamError('The server keeps refusing this stream. Try again later.')
  }
}

const sizeOf = (path: string) => { try { return statSync(path).size } catch { return 0 } }

/**
 * Fetches one file of the stream into `path`, writing each chunk as it arrives. A fetch that stops partway (a pause,
 * a dropped connection) leaves `path.part`, and the next one asks only for the rest of it. Only a server that
 * doesn't answer ranges makes the file start again. `got` hears each chunk's size. Returns the file's size.
 */
async function fetchFile(url: string, path: string, headers: Record<string, string>, signal: AbortSignal, got: (n: number) => void): Promise<number> {
  const part = path + '.part'
  let last: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    const have = sizeOf(part)
    try {
      // No time limit on the whole fetch: one that keeps sending may take as long as it needs; one that stalls is cut.
      const stall = new AbortController()
      let timer = setTimeout(() => stall.abort(), FETCH_TIMEOUT_MS)
      const res = await fetch(url, { headers: { ...headers, ...(have > 0 ? { Range: `bytes=${have}-` } : {}) }, signal: AbortSignal.any([signal, stall.signal]) })
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) { res.body?.cancel().catch(() => {}); clearTimeout(timer); throw new ExpiredError(`HTTP ${res.status}`) }
      // The part on disk is the whole file already (a fetch stopped just before it was renamed).
      if (res.status === 416 && have > 0) { res.body?.cancel().catch(() => {}); clearTimeout(timer); await rename(part, path); return have }
      if (res.status !== 200 && res.status !== 206) { res.body?.cancel().catch(() => {}); clearTimeout(timer); throw new Error(`The stream answered HTTP ${res.status}.`) }
      const resumed = res.status === 206 && have > 0 && new RegExp(`^bytes ${have}-`).test(res.headers.get('content-range') ?? '')
      // A 200 to a range request: the server sends the file from the start, so the part is written again.
      if (have > 0 && !resumed) got(-have)
      const file = await open(part, resumed ? 'a' : 'w')
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(timer)
          timer = setTimeout(() => stall.abort(), FETCH_TIMEOUT_MS)
          await file.write(chunk)
          got(chunk.byteLength)
        }
      } finally {
        clearTimeout(timer)
        await file.close().catch(() => {})
      }
      if (signal.aborted) throw new Error('stopped')
      const expected = Number(res.headers.get('content-length')) || 0
      const size = sizeOf(part)
      if (expected > 0 && size !== (resumed ? have : 0) + expected) throw new Error('The stream stopped sending.')
      await rename(part, path)
      return size
    } catch (err) {
      if (err instanceof ExpiredError || signal.aborted) throw err
      last = err
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)))
    }
  }
  throw last instanceof Error ? last : new Error('The stream stopped sending.')
}

/** The saved stream is complete and can play. */
export const streamComplete = (folder: string) => existsSync(join(folder, 'complete')) && existsSync(join(folder, MASTER_NAME))

/** Bytes a saved stream takes. */
export function streamBytes(folder: string): number {
  try { return Number(readFileSync(join(folder, 'bytes'), 'utf8')) || 0 } catch { return 0 }
}
