// Segment fingerprinting and matching, ported from the iOS app
// (Services/Segments/{Fingerprinters,SegmentMatchers,SegmentPrint,
// FeatureTimeline}.swift). A viewer marks a part of one episode (an intro, a
// recap); its picture and sound are fingerprinted, and the same part is then
// recognised in other episodes. Pure code: no DOM, no Node, so the renderer's
// worker and the test scripts run the same thing.
//
// Inputs come from FFmpeg (main/segments/reader.ts):
//   - picture: 4 frames a second, each a 64 × 48 brightness thumbnail of
//     the whole frame. Black bars are found in it (`PictureArea`) and the
//     9 × 8 hash grid is laid over the picture inside them, so the same
//     scene hashes the same with or without bars, and at any resolution;
//   - sound: 8 kHz mono PCM.
// iOS does exactly the same from its decoded frames (FrameHasher).

export const VISUAL_FPS = 4
export const FRAME_COLS = 9
export const FRAME_ROWS = 8
export const CELLS = FRAME_COLS * FRAME_ROWS
export const THUMB_W = 64
export const THUMB_H = 48
export const THUMB_BYTES = THUMB_W * THUMB_H
/**
 * Playback speeds a segment is also looked for at, as (length in the
 * playing video) / (length in the recording): PAL releases run film 4 %
 * faster (25 instead of 23.976 frames a second), and the other way round.
 */
export const SPEEDS = [1, 23.976 / 25, 25 / 23.976] as const
export const AUDIO_RATE = 8000
const FRAME_LENGTH = 2048
const HOP_LENGTH = 256
const BAND_COUNT = 33
export const AUDIO_HOP = HOP_LENGTH / AUDIO_RATE

/** Fewer distinct frames than this can't be told apart from chance. */
export const MIN_VISUAL_FRAMES = 8
/** About four seconds of sound. */
export const MIN_AUDIO_CODES = 128

export type DetectionMethod = 'visual' | 'audio' | 'both'
export const usesVisual = (m: DetectionMethod) => m !== 'audio'
export const usesAudio = (m: DetectionMethod) => m !== 'visual'

/**
 * One analysed frame: a 64-bit difference hash (kept as two 32-bit halves)
 * of the picture inside any black bars, and the older hash of the whole
 * frame (`legacy…`), which recordings made before bars were detected use.
 */
export interface VisualSample {
  time: number; hi: number; lo: number; informative: boolean
  legacyHi: number; legacyLo: number; legacyInformative: boolean
}
/** One 32-bit audio sub-fingerprint, taken every `AUDIO_HOP` seconds. */
export interface AudioCode { time: number; code: number }

const popcount = (v: number) => {
  v = v - ((v >>> 1) & 0x55555555)
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

// ── Picture ─────────────────────────────────────────────────────────────

/**
 * `cells` is the frame's brightness on a 9 × 8 grid (row-major). Each cell is
 * compared with its right-hand neighbour: 64 bits that survive re-encoding,
 * resolution changes and small colour shifts. Flat frames (black, white,
 * fades) look alike in every episode, so they're marked uninformative.
 */
export function hashCells(cells: ArrayLike<number>): { hi: number; lo: number; informative: boolean } {
  let lo = 0, hi = 0, strongEdges = 0
  for (let row = 0; row < FRAME_ROWS; row++) {
    for (let col = 0; col < FRAME_COLS - 1; col++) {
      const left = cells[row * FRAME_COLS + col]
      const right = cells[row * FRAME_COLS + col + 1]
      const bit = row * (FRAME_COLS - 1) + col
      if (left < right) { if (bit < 32) lo |= 1 << bit; else hi |= 1 << (bit - 32) }
      if (Math.abs(left - right) > 3) strongEdges++
    }
  }
  let mean = 0
  for (let i = 0; i < CELLS; i++) mean += cells[i]
  mean /= CELLS
  let variance = 0
  for (let i = 0; i < CELLS; i++) variance += (cells[i] - mean) * (cells[i] - mean)
  variance /= CELLS
  return { hi: hi >>> 0, lo: lo >>> 0, informative: Math.sqrt(variance) >= 7 && strongEdges >= 18 }
}

/** Black bars in thumbnail pixels. */
export interface Bars { top: number; bottom: number; left: number; right: number }
const NO_BARS: Bars = { top: 0, bottom: 0, left: 0, right: 0 }

/** Brightness at or below this is black (limited-range video puts black at 16, full range at 0). */
const BLACK = 32
/** A row or column is part of a bar when this share of it is black (burned-in subtitles break up the rest). */
const BAR_SHARE = 0.92
/** Bars are never wider than this share of a side; past it, it's a dark scene. */
const MAX_BAR = 0.36
/** Bars thinner than this are encoder edges, not bars. */
const MIN_BAR = 2
const AREA_HISTORY = 48

/** Bars in one frame, counted from each edge inwards. Null for a frame too dark to tell. */
function barsIn(thumb: ArrayLike<number>, w: number, h: number): Bars | null {
  const darkRow = (y: number) => {
    let dark = 0
    for (let x = 0; x < w; x++) if (thumb[y * w + x] <= BLACK) dark++
    return dark >= w * BAR_SHARE
  }
  const darkColumn = (x: number, top: number, bottom: number) => {
    let dark = 0
    for (let y = top; y < h - bottom; y++) if (thumb[y * w + x] <= BLACK) dark++
    return dark >= (h - top - bottom) * BAR_SHARE
  }
  const maxRows = Math.floor(h * MAX_BAR), maxColumns = Math.floor(w * MAX_BAR)
  let top = 0, bottom = 0, left = 0, right = 0
  while (top < maxRows && darkRow(top)) top++
  while (bottom < maxRows && darkRow(h - 1 - bottom)) bottom++
  // A frame that's dark right to the limit is a dark scene: it says nothing about the bars.
  if (top >= maxRows && bottom >= maxRows) return null
  while (left < maxColumns && darkColumn(left, top, bottom)) left++
  while (right < maxColumns && darkColumn(w - 1 - right, top, bottom)) right++
  if (left >= maxColumns && right >= maxColumns) return null
  return { top, bottom, left, right }
}

/**
 * Where the picture is in one stream's frames, learnt over the last dozen
 * seconds. Bars never change within a stream, but a single frame can't
 * tell them apart from a dark scene (which looks like wider bars) or from
 * subtitles burned into a bar (which look like a narrower one). So each
 * side takes a low percentile of recent frames, and opposite sides are
 * made equal using the wider of the two: bars are always symmetric, and a
 * side that subtitles narrowed is the one that's wrong.
 */
export class PictureArea {
  private history: Bars[] = []

  constructor(readonly width = THUMB_W, readonly height = THUMB_H) {}

  observe(thumb: ArrayLike<number>): Bars {
    const bars = barsIn(thumb, this.width, this.height)
    if (bars) {
      this.history.push(bars)
      if (this.history.length > AREA_HISTORY) this.history.shift()
    }
    return this.current()
  }

  current(): Bars {
    if (!this.history.length) return NO_BARS
    const side = (pick: (b: Bars) => number) => {
      const values = this.history.map(pick).sort((a, b) => a - b)
      const value = values[Math.floor((values.length - 1) * 0.25)]
      return value < MIN_BAR ? 0 : value
    }
    const vertical = Math.max(side(b => b.top), side(b => b.bottom))
    const horizontal = Math.max(side(b => b.left), side(b => b.right))
    return { top: vertical, bottom: vertical, left: horizontal, right: horizontal }
  }
}

/**
 * The 9 × 8 grid of average brightness over the picture inside `bars`,
 * leaving a small margin (6 % at the sides, 8 % top and bottom) so channel
 * logos and edge junk matter less. Each cell is the exact area average of
 * the thumbnail pixels it covers.
 */
export function gridCells(thumb: ArrayLike<number>, w: number, h: number, bars: Bars): Float64Array {
  const aw = w - bars.left - bars.right, ah = h - bars.top - bars.bottom
  const x0 = bars.left + aw * 0.06, x1 = bars.left + aw * 0.94
  const y0 = bars.top + ah * 0.08, y1 = bars.top + ah * 0.92
  const cw = (x1 - x0) / FRAME_COLS, ch = (y1 - y0) / FRAME_ROWS
  const cells = new Float64Array(CELLS)
  for (let row = 0; row < FRAME_ROWS; row++) {
    const top = y0 + row * ch, bottom = top + ch
    for (let col = 0; col < FRAME_COLS; col++) {
      const left = x0 + col * cw, right = left + cw
      let sum = 0, weight = 0
      for (let y = Math.floor(top); y < Math.ceil(bottom) && y < h; y++) {
        const wy = Math.min(bottom, y + 1) - Math.max(top, y)
        if (wy <= 0) continue
        for (let x = Math.floor(left); x < Math.ceil(right) && x < w; x++) {
          const wx = Math.min(right, x + 1) - Math.max(left, x)
          if (wx <= 0) continue
          sum += thumb[y * w + x] * wx * wy
          weight += wx * wy
        }
      }
      cells[row * FRAME_COLS + col] = weight > 0 ? sum / weight : 0
    }
  }
  return cells
}

/** One thumbnail → its sample, with the bars `area` has learnt for this stream. */
export function hashThumb(thumb: ArrayLike<number>, time: number, area: PictureArea): VisualSample {
  const bars = area.observe(thumb)
  const cropped = hashCells(gridCells(thumb, area.width, area.height, bars))
  const whole = hashCells(gridCells(thumb, area.width, area.height, NO_BARS))
  return {
    time, hi: cropped.hi, lo: cropped.lo, informative: cropped.informative,
    legacyHi: whole.hi, legacyLo: whole.lo, legacyInformative: whole.informative
  }
}

/**
 * Thumbnails read by FFmpeg (`THUMB_BYTES` each, `fps` per second from
 * `from`) → samples. Pass the same `area` for every read of one stream.
 */
export function samplesFromFrames(frames: Uint8Array, from: number, fps = VISUAL_FPS, area = new PictureArea()): VisualSample[] {
  const out: VisualSample[] = []
  for (let i = 0; i + THUMB_BYTES <= frames.length; i += THUMB_BYTES) {
    out.push(hashThumb(frames.subarray(i, i + THUMB_BYTES), from + i / THUMB_BYTES / fps, area))
  }
  return out
}

// ── Sound ───────────────────────────────────────────────────────────────

/**
 * Audio sub-fingerprints in the style of Haitsma & Kalker: 256 ms windows
 * every 32 ms, each giving 32 bits that say whether the energy difference
 * between neighbouring bands (300–2000 Hz, log-spaced) grew or shrank since
 * the previous window. Loudness doesn't change the bits, and the same music
 * gives nearly the same bits in every episode.
 */
export class AudioFingerprinter {
  private static tables?: { cos: Float64Array; sin: Float64Array; rev: Uint16Array; window: Float64Array; edges: number[] }
  private static prepare() {
    if (this.tables) return this.tables
    const n = FRAME_LENGTH
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2)
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n) }
    const bits = Math.log2(n)
    const rev = new Uint16Array(n)
    for (let i = 0; i < n; i++) {
      let r = 0
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b)
      rev[i] = r
    }
    const window = new Float64Array(n)
    for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n)
    const binHz = AUDIO_RATE / n
    const edges: number[] = []
    for (let i = 0; i <= BAND_COUNT; i++) {
      const f = 300 * Math.pow(2000 / 300, i / BAND_COUNT)
      let bin = Math.round(f / binHz)
      if (edges.length && bin <= edges[edges.length - 1]) bin = edges[edges.length - 1] + 1
      edges.push(bin)
    }
    return (this.tables = { cos, sin, rev, window, edges })
  }

  private ring = new Float64Array(FRAME_LENGTH)
  private ringIndex = 0
  private filled = 0
  private sinceCode = 0
  private produced = 0
  private previous: Float64Array | null = null
  private re = new Float64Array(FRAME_LENGTH)
  private im = new Float64Array(FRAME_LENGTH)

  /** `startTime` is where the first sample sits on the video's timeline. */
  constructor(private startTime: number) { AudioFingerprinter.prepare() }

  /** Feeds a continuous run of mono samples (Int16 PCM or floats in -1…1). */
  append(samples: Int16Array | Float32Array): AudioCode[] {
    const scale = samples instanceof Int16Array ? 1 / 32768 : 1
    const codes: AudioCode[] = []
    for (let i = 0; i < samples.length; i++) {
      this.ring[this.ringIndex] = samples[i] * scale
      this.ringIndex = (this.ringIndex + 1) % FRAME_LENGTH
      this.filled = Math.min(FRAME_LENGTH, this.filled + 1)
      this.produced++
      this.sinceCode++
      if (this.filled < FRAME_LENGTH || this.sinceCode < HOP_LENGTH) continue
      this.sinceCode = 0
      const bands = this.analyse()
      const before = this.previous
      this.previous = bands
      if (!before) continue
      let total = 0
      for (let b = 0; b < BAND_COUNT; b++) total += bands[b]
      let code = 0
      if (total > 1e-9) {
        for (let b = 0; b < BAND_COUNT - 1; b++) {
          const now = bands[b] - bands[b + 1]
          const prev = before[b] - before[b + 1]
          if (now - prev > 0) code |= 1 << b
        }
      }
      // Centre of the analysed window.
      codes.push({ time: this.startTime + (this.produced - FRAME_LENGTH / 2) / AUDIO_RATE, code: code >>> 0 })
    }
    return codes
  }

  private analyse(): Float64Array {
    const { cos, sin, rev, window, edges } = AudioFingerprinter.prepare()
    const n = FRAME_LENGTH
    const { re, im, ring } = this
    // Oldest sample first, windowed, in bit-reversed order.
    for (let i = 0; i < n; i++) { re[rev[i]] = ring[(this.ringIndex + i) % n] * window[i]; im[rev[i]] = 0 }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size
      for (let start = 0; start < n; start += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = start + k, b = a + half
          const tr = re[b] * cos[t] - im[b] * sin[t]
          const ti = re[b] * sin[t] + im[b] * cos[t]
          re[b] = re[a] - tr; im[b] = im[a] - ti
          re[a] += tr; im[a] += ti
        }
      }
    }
    const bands = new Float64Array(BAND_COUNT)
    for (let b = 0; b < BAND_COUNT; b++) {
      const lo = Math.min(edges[b], n / 2 - 1)
      const hi = Math.min(Math.max(edges[b + 1], lo + 1), n / 2)
      let sum = 0
      for (let k = lo; k < hi; k++) sum += re[k] * re[k] + im[k] * im[k]
      bands[b] = sum
    }
    return bands
  }
}

/**
 * Codes for one continuous run of 8 kHz sound (starting at `from` s), once
 * at each of `SPEEDS`. Sound played at another speed is resampled back to
 * the recording's speed first, which also undoes the change in pitch (PAL
 * speed-up raises it about 0.7 of a semitone, enough to scramble the bits).
 * Codes for speed `k` are timed in the recording's seconds: `time × k` is
 * where they sit in this video.
 */
export function audioCodesAtSpeeds(samples: Int16Array | Float32Array, from: number): { speed: number; codes: AudioCode[] }[] {
  return SPEEDS.map(speed => {
    if (speed === 1) return { speed, codes: new AudioFingerprinter(from).append(samples) }
    // y[j] = x[j × speed], linearly interpolated: the sound as it would be at the recording's speed.
    const scale = samples instanceof Int16Array ? 1 / 32768 : 1
    const length = Math.floor((samples.length - 1) / speed)
    const resampled = new Float32Array(Math.max(0, length))
    for (let j = 0; j < length; j++) {
      const position = j * speed
      const i = Math.floor(position), t = position - i
      resampled[j] = (samples[i] * (1 - t) + samples[i + 1] * t) * scale
    }
    return { speed, codes: new AudioFingerprinter(from / speed).append(resampled) }
  })
}

// ── Prints ──────────────────────────────────────────────────────────────

/** The fingerprints of a recorded segment, relative to its start. */
export interface SegmentPrint {
  /**
   * 1: picture hashed over the whole frame (recordings made before black
   * bars were detected), matched against the samples' `legacy…` hashes.
   * 2: picture hashed inside the bars.
   */
  version: number
  duration: number
  /** Informative frames only, in time order. */
  visualTimes: Float32Array
  visualHi: Uint32Array
  visualLo: Uint32Array
  /** Contiguous audio codes: the first sits `audioStart` s in, the rest follow every `audioHop` s. */
  audioStart: number
  audioHop: number
  audioCodes: Uint32Array
}

export const printHasVisual = (p: SegmentPrint) => p.visualHi.length >= MIN_VISUAL_FRAMES
export const printHasAudio = (p: SegmentPrint) => p.audioCodes.length >= MIN_AUDIO_CODES

/** The part of a fingerprinted read between `start` and `end` (video seconds). */
export function buildPrint(frames: VisualSample[], codes: AudioCode[], start: number, end: number): SegmentPrint {
  const kept = frames.filter(f => f.informative && f.time >= start && f.time <= end)
  const run = codes.filter(c => c.time >= start && c.time <= end)
  return {
    version: PRINT_VERSION,
    duration: end - start,
    visualTimes: Float32Array.from(kept, f => f.time - start),
    visualHi: Uint32Array.from(kept, f => f.hi),
    visualLo: Uint32Array.from(kept, f => f.lo),
    audioStart: run.length ? run[0].time - start : 0,
    audioHop: AUDIO_HOP,
    audioCodes: Uint32Array.from(run, c => c.code)
  }
}

// File format, as on iOS: "VSEG", version byte, little-endian fields.
// Versions 1 and 2 share the layout; the version says how the picture was hashed.
const MAGIC = [0x56, 0x53, 0x45, 0x47]
export const PRINT_VERSION = 2

export function encodePrint(p: SegmentPrint): Uint8Array {
  const out = new Uint8Array(5 + 8 + 4 + p.visualHi.length * 12 + 8 + 8 + 4 + p.audioCodes.length * 4)
  const view = new DataView(out.buffer)
  out.set(MAGIC, 0); out[4] = p.version === 1 ? 1 : PRINT_VERSION
  let o = 5
  view.setFloat64(o, p.duration, true); o += 8
  view.setUint32(o, p.visualHi.length, true); o += 4
  for (let i = 0; i < p.visualHi.length; i++) {
    view.setFloat32(o, p.visualTimes[i], true); o += 4
    view.setUint32(o, p.visualLo[i], true); o += 4
    view.setUint32(o, p.visualHi[i], true); o += 4
  }
  view.setFloat64(o, p.audioStart, true); o += 8
  view.setFloat64(o, p.audioHop, true); o += 8
  view.setUint32(o, p.audioCodes.length, true); o += 4
  for (let i = 0; i < p.audioCodes.length; i++) { view.setUint32(o, p.audioCodes[i], true); o += 4 }
  return out
}

export function decodePrint(bytes: Uint8Array): SegmentPrint | null {
  try {
    if (bytes.length < 17 || MAGIC.some((b, i) => bytes[i] !== b) || (bytes[4] !== 1 && bytes[4] !== 2)) return null
    const version = bytes[4]
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let o = 5
    const duration = view.getFloat64(o, true); o += 8
    const count = view.getUint32(o, true); o += 4
    if (count > 1_000_000 || o + count * 12 + 20 > bytes.length) return null
    const times = new Float32Array(count), hi = new Uint32Array(count), lo = new Uint32Array(count)
    for (let i = 0; i < count; i++) {
      times[i] = view.getFloat32(o, true); o += 4
      lo[i] = view.getUint32(o, true); o += 4
      hi[i] = view.getUint32(o, true); o += 4
    }
    const audioStart = view.getFloat64(o, true); o += 8
    const audioHop = view.getFloat64(o, true); o += 8
    const audioCount = view.getUint32(o, true); o += 4
    if (audioCount > 10_000_000 || o + audioCount * 4 > bytes.length) return null
    const codes = new Uint32Array(audioCount)
    for (let i = 0; i < audioCount; i++) { codes[i] = view.getUint32(o, true); o += 4 }
    if (!Number.isFinite(duration) || duration <= 0) return null
    return { version, duration, visualTimes: times, visualHi: hi, visualLo: lo, audioStart, audioHop, audioCodes: codes }
  } catch { return null }
}

// ── Matching ────────────────────────────────────────────────────────────

const clamp01 = (c: number) => Math.min(1, Math.max(0, c))

/**
 * Finds a recorded segment's frames in live footage. Every informative frame
 * is compared with the recorded ones; each close one (small Hamming distance
 * over 64 bits) votes for where the segment would have started (`live time −
 * recorded time`). Footage that really is the segment piles its votes onto
 * one start time; chance look-alikes scatter. `confidence` (0…1, 0.5 default)
 * trades finding re-cut versions against false matches.
 */
export class VisualMatcher {
  private votes: { live: number; start: number; reference: number; speed: number }[] = []
  readonly maxDistance: number
  private readonly minLive: number
  private readonly minReference: number
  private readonly minSpan: number
  /** Recorded before bars were detected: compare with the whole-frame hashes. */
  private readonly legacy: boolean
  /** Closest any live frame has come, in bits (for "why wasn't it found"). */
  closest = Infinity
  /** Speed of the last match (see `SPEEDS`). */
  speed = 1
  private static readonly VOTES_PER_FRAME = 6
  private static readonly WINDOW = 15
  private static readonly CLUSTER = 0.6

  private constructor(private print: SegmentPrint, confidence: number) {
    const c = clamp01(confidence)
    this.maxDistance = Math.round(14 - 8 * c)
    this.minLive = 3 + Math.round(6 * c)
    this.minReference = 2 + Math.round(6 * c)
    this.minSpan = 0.5 + 2 * c
    this.legacy = print.version < 2
  }

  static make(print: SegmentPrint, confidence = 0.5): VisualMatcher | null {
    return printHasVisual(print) ? new VisualMatcher(print, confidence) : null
  }

  reset() { this.votes = [] }

  /** The live start time of the segment once it's recognised; `speed` says how fast it plays here. */
  add(sample: VisualSample): number | null {
    this.votes = this.votes.filter(v => !(v.live < sample.time - VisualMatcher.WINDOW || v.live > sample.time + 1))
    const informative = this.legacy ? sample.legacyInformative : sample.informative
    if (!informative) return null
    const hi = this.legacy ? sample.legacyHi : sample.hi
    const lo = this.legacy ? sample.legacyLo : sample.lo
    const { visualHi, visualLo, visualTimes } = this.print
    const candidates: { distance: number; index: number }[] = []
    for (let i = 0; i < visualHi.length; i++) {
      const distance = popcount((visualHi[i] ^ hi) >>> 0) + popcount((visualLo[i] ^ lo) >>> 0)
      if (distance < this.closest) this.closest = distance
      if (distance <= this.maxDistance) candidates.push({ distance, index: i })
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => a.distance - b.distance)
    // Each close frame votes for a start at every speed; only the right speed lines its votes up.
    for (const c of candidates.slice(0, VisualMatcher.VOTES_PER_FRAME)) {
      for (const speed of SPEEDS) {
        this.votes.push({ live: sample.time, start: sample.time - visualTimes[c.index] * speed, reference: c.index, speed })
      }
    }
    return this.bestCluster()
  }

  private bestCluster(): number | null {
    let best: { score: number; starts: number[]; speed: number } | null = null
    for (const speed of SPEEDS) {
      const sorted = this.votes.filter(v => v.speed === speed).sort((a, b) => a.start - b.start)
      let lower = 0
      for (let upper = 0; upper < sorted.length; upper++) {
        while (sorted[upper].start - sorted[lower].start > VisualMatcher.CLUSTER) lower++
        const group = sorted.slice(lower, upper + 1)
        const live = new Set(group.map(v => Math.round(v.live * 10)))
        const refs = new Set(group.map(v => v.reference))
        if (live.size < this.minLive || refs.size < this.minReference) continue
        let first = Infinity, last = -Infinity
        for (const v of group) { first = Math.min(first, v.live); last = Math.max(last, v.live) }
        if (last - first < this.minSpan) continue
        const score = live.size + refs.size
        // Normal speed wins a tie: it's by far the most common.
        if (!best || score > best.score) best = { score, starts: group.map(v => v.start), speed }
      }
    }
    if (!best) return null
    this.speed = best.speed
    const starts = best.starts.sort((a, b) => a - b)
    return starts[Math.floor(starts.length / 2)]
  }
}

/**
 * Finds a recorded segment's sound by sliding the last two seconds of live
 * audio codes along the recording and measuring the bit error rate.
 * Unrelated audio sits near 50 % errors; the same audio, even re-encoded,
 * well under 30 %.
 */
export class AudioMatcher {
  static readonly BLOCK = 64
  private static readonly CHECK_EVERY = 8
  private live: AudioCode[] = []
  private sinceCheck = 0
  private pending: number | null = null
  readonly threshold: number
  private readonly strongThreshold: number
  private readonly hop: number
  /** Lowest share of wrong bits any check has found (for "why wasn't it found"). */
  closest = 1

  /**
   * `speed`: the playing video's speed against the recording (see `SPEEDS`).
   * Feed it codes made at that speed (`audioCodesAtSpeeds`); it answers in
   * this video's own seconds.
   */
  private constructor(private print: SegmentPrint, confidence: number, readonly speed: number) {
    const c = clamp01(confidence)
    this.threshold = 0.38 - 0.16 * c
    this.strongThreshold = this.threshold - 0.10
    this.hop = print.audioHop > 0 ? print.audioHop : AUDIO_HOP
  }

  static make(print: SegmentPrint, confidence = 0.5, speed = 1): AudioMatcher | null {
    return printHasAudio(print) && print.audioCodes.length > AudioMatcher.BLOCK ? new AudioMatcher(print, confidence, speed) : null
  }

  reset() { this.live = []; this.sinceCheck = 0; this.pending = null }

  add(codes: AudioCode[]): number | null {
    let result: number | null = null
    for (const code of codes) {
      // A jump in the timeline (seek, new run) starts over.
      const last = this.live[this.live.length - 1]
      if (last && Math.abs(code.time - last.time - this.hop) > this.hop * 1.5) this.reset()
      this.live.push(code)
      if (this.live.length > AudioMatcher.BLOCK * 2) this.live.splice(0, this.live.length - AudioMatcher.BLOCK * 2)
      this.sinceCheck++
      if (this.live.length >= AudioMatcher.BLOCK && this.sinceCheck >= AudioMatcher.CHECK_EVERY) {
        this.sinceCheck = 0
        const found = this.check()
        if (found !== null) result = found
      }
    }
    return result
  }

  private check(): number | null {
    const block = this.live.slice(-AudioMatcher.BLOCK)
    const blockCodes = block.map(c => c.code)
    // Mostly digital silence: nothing to recognise.
    if (blockCodes.filter(c => c === 0).length * 5 >= AudioMatcher.BLOCK) { this.pending = null; return null }
    const codes = this.print.audioCodes
    let bestErrors = Infinity
    let bestPosition = -1
    const positions = codes.length - AudioMatcher.BLOCK
    for (let position = 0; position <= positions; position++) {
      let errors = 0
      let i = 0
      while (i < AudioMatcher.BLOCK) {
        errors += popcount((codes[position + i] ^ blockCodes[i]) >>> 0)
        if (errors >= bestErrors) break
        i++
      }
      if (i === AudioMatcher.BLOCK && errors < bestErrors) { bestErrors = errors; bestPosition = position }
    }
    if (bestPosition < 0) { this.pending = null; return null }
    const rate = bestErrors / (AudioMatcher.BLOCK * 32)
    if (rate < this.closest) this.closest = rate
    if (rate > this.threshold) { this.pending = null; return null }
    // Codes at another speed are timed in the recording's seconds: × speed puts them back in this video.
    const segmentStart = (block[0].time - (this.print.audioStart + bestPosition * this.hop)) * this.speed
    if (rate <= this.strongThreshold) { this.pending = null; return segmentStart }
    // A weaker hit counts once the next check agrees with it.
    if (this.pending !== null && Math.abs(this.pending - segmentStart) < 0.25) { this.pending = null; return segmentStart }
    this.pending = segmentStart
    return null
  }
}

// ── Scanning ────────────────────────────────────────────────────────────

export interface ScanTarget { id: string; print: SegmentPrint; method: DetectionMethod; confidence: number }

/**
 * Looks for several recorded segments in footage fed in order, one read at
 * a time. A target is matched until found, then dropped.
 */
/** A segment found in footage. `speed`: its length here is the recorded length × speed. */
export interface ScanFound { id: string; start: number; speed: number }

/** How close a segment that hasn't been found has come, for the log. */
export interface ScanClosest {
  id: string
  /** Fewest differing bits of any frame, and the most a match allows. */
  picture?: [number, number]
  /** Lowest share of wrong sound bits, and the most a match allows. */
  sound?: [number, number]
}

/** Sound codes for one read: at normal speed only, or at every one of `SPEEDS`. */
export type ScanAudio = AudioCode[] | { speed: number; codes: AudioCode[] }[]

export class SegmentScanner {
  private visual = new Map<string, VisualMatcher>()
  /** One matcher per speed. */
  private audio = new Map<string, AudioMatcher[]>()

  constructor(targets: ScanTarget[]) {
    for (const t of targets) {
      if (usesVisual(t.method)) { const m = VisualMatcher.make(t.print, t.confidence); if (m) this.visual.set(t.id, m) }
      if (usesAudio(t.method)) {
        const list = SPEEDS.map(speed => AudioMatcher.make(t.print, t.confidence, speed)).filter((m): m is AudioMatcher => !!m)
        if (list.length) this.audio.set(t.id, list)
      }
    }
  }

  get remaining() { return new Set([...this.visual.keys(), ...this.audio.keys()]) }

  /** Footage from a new place: matchers forget what they were collecting. */
  jump() {
    for (const m of this.visual.values()) m.reset()
    for (const list of this.audio.values()) for (const m of list) m.reset()
  }

  /** Feeds one continuous read; returns the segments found in it. */
  feed(frames: VisualSample[], audio: ScanAudio): ScanFound[] {
    const bySpeed = audio.length && 'speed' in audio[0]
      ? audio as { speed: number; codes: AudioCode[] }[]
      : [{ speed: 1, codes: audio as AudioCode[] }]
    const found: ScanFound[] = []
    const resolve = (id: string, start: number, speed: number) => {
      if (found.some(f => f.id === id)) return
      found.push({ id, start, speed })
      this.visual.delete(id)
      this.audio.delete(id)
    }
    for (const sample of frames) {
      for (const [id, matcher] of [...this.visual]) {
        const start = matcher.add(sample)
        if (start !== null) resolve(id, start, matcher.speed)
      }
    }
    for (const [id, list] of [...this.audio]) {
      for (const matcher of list) {
        const codes = bySpeed.find(b => b.speed === matcher.speed)?.codes
        if (!codes?.length) continue
        const start = matcher.add(codes)
        if (start !== null) { resolve(id, start, matcher.speed); break }
      }
    }
    return found
  }

  /** How close each segment still being looked for has come. */
  closest(): ScanClosest[] {
    return [...this.remaining].map(id => {
      const visual = this.visual.get(id)
      const audio = this.audio.get(id)
      const entry: ScanClosest = { id }
      if (visual && Number.isFinite(visual.closest)) entry.picture = [visual.closest, visual.maxDistance]
      if (audio?.length) entry.sound = [Math.min(...audio.map(m => m.closest)), audio[0].threshold]
      return entry
    })
  }
}

/** "picture 19 bits (a match needs ≤ 10), sound 41 % wrong (needs ≤ 30 %)". */
export function describeClosest(c: ScanClosest): string {
  const parts: string[] = []
  if (c.picture) parts.push(`picture ${c.picture[0]} bits off (a match needs ≤ ${c.picture[1]})`)
  if (c.sound) parts.push(`sound ${Math.round(c.sound[0] * 100)} % wrong (needs ≤ ${Math.round(c.sound[1] * 100)} %)`)
  return parts.length ? parts.join(', ') : 'nothing comparable seen yet'
}
