// Keyframe times of a remote MKV or MP4 file, read from its index with a few
// HTTP range requests (no need to download the file). The local HLS stream
// (media/remux.ts) cuts segments exactly on these, because the video is copied
// rather than re-encoded and a segment can only start on a keyframe.
//   MKV: the Cues element, found through the SeekHead.
//   MP4: the video track's sync-sample table (stss) and timing (stts/ctts/elst).
import { DESKTOP_UA } from '../http'

const HEAD_BYTES = 256 * 1024
const MAX_INDEX_BYTES = 32 * 1024 * 1024

async function range(url: string, start: number, length: number): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${start + length - 1}`, 'User-Agent': DESKTOP_UA },
    signal: AbortSignal.timeout(15_000)
  })
  if (res.status !== 206 && !(res.status === 200 && start === 0)) {
    res.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${res.status}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  return res.status === 200 ? buf.subarray(0, length) : buf
}

// ── Matroska (EBML) ──────────────────────────────────────────────────
const EBML = { Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimestampScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, Cluster: 0x1f43b675 }

interface El { id: number; start: number; dataStart: number; size: number | null }

/** Element header at `at`, or null if the buffer ends first. Unknown sizes give size null. */
function header(b: Buffer, at: number): El | null {
  if (at >= b.length) return null
  const first = b[at]
  const idLen = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : 0
  if (!idLen || at + idLen >= b.length) return null
  let id = 0
  for (let i = 0; i < idLen; i++) id = id * 256 + b[at + i]
  const s0 = b[at + idLen]
  let len = 1
  while (len <= 8 && !(s0 & (0x80 >> (len - 1)))) len++
  if (len > 8 || at + idLen + len > b.length) return null
  let size = s0 & (0xff >> len)
  let allOnes = size === (0xff >> len)
  for (let i = 1; i < len; i++) { const v = b[at + idLen + i]; size = size * 256 + v; if (v !== 0xff) allOnes = false }
  return { id, start: at, dataStart: at + idLen + len, size: allOnes ? null : size }
}

function uint(b: Buffer, e: El): number {
  let v = 0
  for (let i = 0; i < (e.size ?? 0); i++) v = v * 256 + b[e.dataStart + i]
  return v
}

/** Children of [from, to) in `b`; stops at the buffer's end. */
function* children(b: Buffer, from: number, to: number): Generator<El> {
  let at = from
  while (at < Math.min(to, b.length)) {
    const e = header(b, at)
    if (!e || e.size === null) return
    yield e
    at = e.dataStart + e.size
  }
}

async function mkvKeyframes(url: string): Promise<number[] | null> {
  const head = await range(url, 0, HEAD_BYTES)
  // EBML header, then the Segment.
  const ebml = header(head, 0)
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === null) return null
  const seg = header(head, ebml.dataStart + ebml.size)
  if (!seg || seg.id !== EBML.Segment) return null
  const base = seg.dataStart
  const end = seg.size === null ? Infinity : base + seg.size

  const positions = new Map<number, number>()
  let scale = 1_000_000
  let videoTrack: number | null = null
  const readInfo = (b: Buffer, e: El) => {
    for (const c of children(b, e.dataStart, e.dataStart + e.size!)) if (c.id === EBML.TimestampScale) scale = uint(b, c)
  }
  const readTracks = (b: Buffer, e: El) => {
    for (const t of children(b, e.dataStart, e.dataStart + e.size!)) {
      if (t.id !== EBML.TrackEntry) continue
      let num = 0, type = 0
      for (const c of children(b, t.dataStart, t.dataStart + t.size!)) {
        if (c.id === EBML.TrackNumber) num = uint(b, c)
        else if (c.id === EBML.TrackType) type = uint(b, c)
      }
      if (type === 1 && videoTrack === null) videoTrack = num
    }
  }
  let gotInfo = false, gotTracks = false
  // Top-level elements in the first chunk, up to the first Cluster.
  let at = base
  while (at < Math.min(end, head.length)) {
    const e = header(head, at)
    if (!e || e.size === null || e.id === EBML.Cluster) break
    const complete = e.dataStart + e.size <= head.length
    if (e.id === EBML.SeekHead && complete) {
      for (const s of children(head, e.dataStart, e.dataStart + e.size)) {
        if (s.id !== EBML.Seek) continue
        let id = 0, pos = -1
        for (const c of children(head, s.dataStart, s.dataStart + s.size!)) {
          if (c.id === EBML.SeekID) id = uint(head, c)
          else if (c.id === EBML.SeekPosition) pos = uint(head, c)
        }
        if (id && pos >= 0 && !positions.has(id)) positions.set(id, pos)
      }
    } else if (e.id === EBML.Info && complete) { readInfo(head, e); gotInfo = true }
    else if (e.id === EBML.Tracks && complete) { readTracks(head, e); gotTracks = true }
    at = e.dataStart + e.size
  }

  /** Reads a whole top-level element at a SeekHead position. */
  const fetchElement = async (id: number): Promise<{ b: Buffer; e: El } | null> => {
    const pos = positions.get(id)
    if (pos === undefined) return null
    const h = await range(url, base + pos, 16)
    const e = header(h, 0)
    if (!e || e.id !== id || e.size === null || e.size > MAX_INDEX_BYTES) return null
    const b = await range(url, base + pos, e.dataStart + e.size)
    const full = header(b, 0)
    return full ? { b, e: full } : null
  }
  if (!gotInfo) { const r = await fetchElement(EBML.Info); if (r) readInfo(r.b, r.e) }
  if (!gotTracks) { const r = await fetchElement(EBML.Tracks); if (r) readTracks(r.b, r.e) }
  if (videoTrack === null) return null

  const cues = await fetchElement(EBML.Cues)
  if (!cues) return null
  const times: number[] = []
  for (const p of children(cues.b, cues.e.dataStart, cues.e.dataStart + cues.e.size!)) {
    if (p.id !== EBML.CuePoint) continue
    let time = -1, video = false
    for (const c of children(cues.b, p.dataStart, p.dataStart + p.size!)) {
      if (c.id === EBML.CueTime) time = uint(cues.b, c)
      else if (c.id === EBML.CueTrackPositions) {
        for (const t of children(cues.b, c.dataStart, c.dataStart + c.size!)) if (t.id === EBML.CueTrack && uint(cues.b, t) === videoTrack) video = true
      }
    }
    if (video && time >= 0) times.push((time * scale) / 1e9)
  }
  return times
}

// ── MP4 / MOV ────────────────────────────────────────────────────────
interface Box { type: string; start: number; dataStart: number; end: number }

function* boxes(b: Buffer, from: number, to: number): Generator<Box> {
  let at = from
  while (at + 8 <= to) {
    let size = b.readUInt32BE(at)
    const type = b.toString('latin1', at + 4, at + 8)
    let dataStart = at + 8
    if (size === 1) { size = Number(b.readBigUInt64BE(at + 8)); dataStart = at + 16 } else if (size === 0) size = to - at
    if (size < 8 || at + size > to) return
    yield { type, start: at, dataStart, end: at + size }
    at += size
  }
}
const child = (b: Buffer, parent: Box, type: string) => { for (const x of boxes(b, parent.dataStart, parent.end)) if (x.type === type) return x; return null }
const path = (b: Buffer, parent: Box, ...types: string[]) => types.reduce<Box | null>((p, t) => (p ? child(b, p, t) : null), parent)

async function mp4Keyframes(url: string): Promise<number[] | null> {
  // Walk top-level boxes with small reads until moov.
  let at = 0
  let moov: Buffer | null = null
  for (let i = 0; i < 64 && !moov; i++) {
    const h = await range(url, at, 16)
    if (h.length < 8) return null
    let size = h.readUInt32BE(0)
    const type = h.toString('latin1', 4, 8)
    if (size === 1) size = Number(h.readBigUInt64BE(8))
    if (size < 8) return null
    if (type === 'moov') { if (size > MAX_INDEX_BYTES) return null; moov = await range(url, at, size) }
    at += size
  }
  if (!moov) return null
  const root: Box = { type: 'moov', start: 0, dataStart: 8, end: moov.length }
  for (const trak of boxes(moov, root.dataStart, root.end)) {
    if (trak.type !== 'trak') continue
    const hdlr = path(moov, trak, 'mdia', 'hdlr')
    if (!hdlr || moov.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12) !== 'vide') continue
    const mdhd = path(moov, trak, 'mdia', 'mdhd')
    const stbl = path(moov, trak, 'mdia', 'minf', 'stbl')
    if (!mdhd || !stbl) return null
    const v1 = moov[mdhd.dataStart] === 1
    const timescale = moov.readUInt32BE(mdhd.dataStart + (v1 ? 20 : 12))
    const stts = child(moov, stbl, 'stts')
    const stss = child(moov, stbl, 'stss')
    const ctts = child(moov, stbl, 'ctts')
    if (!stts || !timescale) return null
    // Edit list: presentation starts at media_time.
    let shift = 0
    const elst = path(moov, trak, 'edts', 'elst')
    if (elst) {
      const ver = moov[elst.dataStart]
      const count = moov.readUInt32BE(elst.dataStart + 4)
      for (let i = 0, p = elst.dataStart + 8; i < count; i++, p += ver === 1 ? 20 : 12) {
        const mediaTime = ver === 1 ? Number(moov.readBigInt64BE(p + 8)) : moov.readInt32BE(p + 4)
        if (mediaTime >= 0) { shift = mediaTime; break }
      }
    }
    const sync = new Set<number>()
    if (stss) for (let i = 0, n = moov.readUInt32BE(stss.dataStart + 4); i < n; i++) sync.add(moov.readUInt32BE(stss.dataStart + 8 + i * 4))
    // Composition offsets per sample, run-length encoded.
    const cttsRuns: [number, number][] = []
    if (ctts) {
      const ver = moov[ctts.dataStart]
      for (let i = 0, n = moov.readUInt32BE(ctts.dataStart + 4); i < n; i++) {
        const p = ctts.dataStart + 8 + i * 8
        cttsRuns.push([moov.readUInt32BE(p), ver === 1 ? moov.readInt32BE(p + 4) : moov.readUInt32BE(p + 4)])
      }
    }
    const times: number[] = []
    let sample = 1, dts = 0, run = 0, runLeft = cttsRuns[0]?.[0] ?? 0
    for (let i = 0, n = moov.readUInt32BE(stts.dataStart + 4); i < n; i++) {
      const p = stts.dataStart + 8 + i * 8
      const count = moov.readUInt32BE(p), delta = moov.readUInt32BE(p + 4)
      for (let j = 0; j < count; j++, sample++, dts += delta) {
        let offset = 0
        if (cttsRuns.length) {
          while (runLeft === 0 && run + 1 < cttsRuns.length) runLeft = cttsRuns[++run][0]
          offset = cttsRuns[run]?.[1] ?? 0
          runLeft--
        }
        if (!stss || sync.has(sample)) times.push((dts + offset - shift) / timescale)
      }
    }
    return times
  }
  return null
}

/**
 * Sorted keyframe times in seconds, or null when the file has no usable index.
 * `container` is ffprobe's format_name.
 */
export async function keyframeTimes(url: string, container: string): Promise<number[] | null> {
  try {
    const times = /matroska|webm/.test(container) ? await mkvKeyframes(url)
      : /mp4|mov/.test(container) ? await mp4Keyframes(url)
        : null
    if (!times || times.length < 2) return null
    return [...new Set(times.map(t => Math.round(t * 1000) / 1000))].filter(t => t >= 0).sort((a, b) => a - b)
  } catch {
    return null
  }
}
