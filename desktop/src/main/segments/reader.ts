// Reads a stretch of a stream's picture and sound for segment matching, the
// desktop counterpart of iOS's HLSStreamReader. FFmpeg opens the stream
// itself (the player isn't involved, so nothing about playback changes) and
// returns:
//   - sound: 8 kHz mono signed 16-bit PCM;
//   - picture: 4 frames a second, each the whole frame reduced to a 64 × 48
//     brightness thumbnail (3072 bytes). Black bars are found in it later
//     (shared/segments.ts), so streams with and without bars match.
// The renderer's worker turns those into fingerprints.
import { spawn, type ChildProcess } from 'node:child_process'
import { DESKTOP_UA } from '../http'
import { ffmpegBin, ffmpegDir } from '../media/ffmpeg'
import { directFileFor } from '../resolvers/torrentio'
import { cacheUrlFor } from '../media/fileCache'
import { THUMB_H, THUMB_W } from '@shared/segments'

export interface ReadRequest {
  id: string
  url: string
  headers?: Record<string, string>
  from: number
  to: number
  audio: boolean
  visual: boolean
}

export interface ReadResult {
  from: number
  /** Signed 16-bit little-endian mono at `rate`. */
  pcm: Uint8Array | null
  rate: number
  /** `THUMB_BYTES` per frame, `fps` frames a second from `from`. */
  frames: Uint8Array | null
  fps: number
}

const RATE = 8000
const FPS = 4
/** Longest read at once; callers read long stretches in pieces. */
const MAX_SECONDS = 720

const running = new Map<string, Set<ChildProcess>>()

export const segmentReaderAvailable = () => !!ffmpegDir()

function validate(req: ReadRequest): ReadRequest {
  if (!req || typeof req.id !== 'string' || typeof req.url !== 'string') throw new Error('Bad request.')
  let url: URL
  try { url = new URL(req.url) } catch { throw new Error('Bad stream address.') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported stream address.')
  const from = Number(req.from), to = Number(req.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) throw new Error('Bad time range.')
  return { ...req, from, to: Math.min(to, from + MAX_SECONDS), audio: !!req.audio, visual: !!req.visual }
}

/** Headers FFmpeg sends with every request for the stream. */
function headerArg(headers: Record<string, string> | undefined): string[] {
  const lines: string[] = []
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || typeof v !== 'string' || /[\r\n]/.test(v) || v.length > 2000) continue
    if (/^(user-agent|host|range|content-length)$/i.test(k)) continue
    lines.push(`${k}: ${v}`)
  }
  return lines.length ? ['-headers', lines.join('\r\n') + '\r\n'] : []
}

function run(id: string, dir: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin(dir, 'ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const set = running.get(id) ?? new Set<ChildProcess>()
    set.add(proc); running.set(id, set)
    const out: Buffer[] = []
    let stderr = ''
    // A stream that stalls shouldn't hold a read open forever.
    const timer = setTimeout(() => proc.kill(), 180_000)
    proc.stdout!.on('data', (d: Buffer) => out.push(d))
    proc.stderr!.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-1500) })
    proc.on('error', err => { clearTimeout(timer); reject(err) })
    proc.on('close', code => {
      clearTimeout(timer)
      set.delete(proc)
      if (!set.size) running.delete(id)
      const data = Buffer.concat(out)
      if (data.length) { resolve(data); return }
      reject(new Error(code === 0 ? 'The stream had nothing to read there.' : (stderr.trim().split('\n').pop() || 'FFmpeg couldn’t read this stream.')))
    })
  })
}

export async function readFeatures(request: ReadRequest): Promise<ReadResult> {
  const req = validate(request)
  const dir = ffmpegDir()
  if (!dir) throw new Error('FFmpeg is missing from this install.')
  // A Torrentio file plays through a local converter that makes pieces on
  // request; reading ahead there would pull it around. Read the file itself,
  // from the local cache, so what the scan reads is never downloaded again.
  const url = directFileFor(req.url) ?? cacheUrlFor(req.url, 'scan') ?? req.url
  const input = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'http,https,tcp,tls,crypto',
    '-user_agent', DESKTOP_UA, ...headerArg(req.headers),
    '-threads', '2', '-ss', req.from.toFixed(3), '-t', (req.to - req.from).toFixed(3), '-i', url
  ]
  const jobs: Promise<unknown>[] = []
  let pcm: Buffer | null = null
  let frames: Buffer | null = null
  if (req.audio) {
    jobs.push(run(req.id, dir, [...input, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'])
      .then(b => { pcm = b }))
  }
  if (req.visual) {
    jobs.push(run(req.id, dir, [...input, '-an', '-map', '0:v:0',
      '-vf', `fps=${FPS},scale=${THUMB_W}:${THUMB_H}:flags=area,format=gray`,
      '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']).then(b => { frames = b }))
  }
  // Either half may fail on its own (a stream without audio still has a picture).
  const results = await Promise.allSettled(jobs)
  if (!pcm && !frames) {
    const failed = results.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined
    throw new Error(failed ? (failed.reason as Error).message : 'Nothing to read.')
  }
  const toBytes = (b: Buffer | null) => (b ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : null)
  return { from: req.from, pcm: toBytes(pcm), rate: RATE, frames: toBytes(frames), fps: FPS }
}

/** Stops every read started under `id` (the viewer moved on). */
export function cancelRead(id: unknown) {
  if (typeof id !== 'string') return
  for (const proc of running.get(id) ?? []) proc.kill()
  running.delete(id)
}
