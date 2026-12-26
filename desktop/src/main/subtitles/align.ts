// Lines a subtitle file up with the playing file, so a subtitle made for
// another release of the video shows its lines when they are spoken.
//
// Two things go wrong with such a file (Torrentio files with SubDL or
// OpenSubtitles tracks):
//   - a constant offset: the other release has a different opening (logos, a
//     recap), so every line is the same few seconds early or late;
//   - drift: the other release ran at another speed. A subtitle timed to a
//     24 fps copy, played over a 23.976 fps one, falls 3.6 s behind per hour;
//     one timed to a 25 fps (PAL) copy, 2.6 s per minute.
//
// Both are one mapping from the video's time v to the subtitle's time s:
//   s = scale · v + offset
// `scale` is one of the few speed changes releases actually have (RATIOS);
// `offset` is found by sliding the subtitle's lines over a reference that
// says when people talk in the playing file: speech in its sound, or the
// lines of its own subtitle track. The scale and offset that line up best
// over a few stretches of the file, far apart, win (the method of ffsubsync,
// with the speed searched too).
//
// Everything here is plain arithmetic, so tests run it without FFmpeg.

/** Bins per second of the activity signals (20 ms each). */
export const RATE = 50

export interface Span { start: number; end: number }

/** When people talk in one stretch of the playing file, `RATE` values a second from `start`. */
export interface RefWindow {
  start: number
  values: Float32Array
  kind: 'speech' | 'subtitles'
}

export interface Ratio {
  /** s = scale · v: the subtitle's seconds per second of the playing video. */
  scale: number
  label: string
  /** Frame rates of the playing video this speed change happens on (any, when absent). */
  on?: number[]
}

const FILM = 24000 / 1001
const TV = 30000 / 1001
/** Speed changes between releases: NTSC's 1.001 (24 ↔ 23.976, 30 ↔ 29.97) and PAL's 25 fps. */
export const RATIOS: Ratio[] = [
  { scale: 1, label: 'same speed' },
  { scale: 1000 / 1001, label: 'made for 24 fps, video is 23.976', on: [FILM, TV, 2 * TV] },
  { scale: 1001 / 1000, label: 'made for 23.976 fps, video is 24', on: [24, 30, 60] },
  { scale: FILM / 25, label: 'made for 25 fps, video is 23.976', on: [FILM] },
  { scale: 25 / FILM, label: 'made for 23.976 fps, video is 25', on: [25] },
  { scale: 24 / 25, label: 'made for 25 fps, video is 24', on: [24] },
  { scale: 25 / 24, label: 'made for 24 fps, video is 25', on: [25] }
]

export interface AlignOptions {
  /** Largest offset searched, in seconds either way. */
  maxShift: number
  ratios: Ratio[]
  /** The playing video's frame rate, when known: only speed changes that happen on it are tried. */
  videoFps?: number | null
}

export interface Alignment {
  scale: number
  offset: number
  label: string
  /** How far the best match stands above the other offsets (robust z-score). */
  confidence: number
  /** Best match over the runner-up more than 2 s away (1 = a tie). */
  margin: number
  /** The best offset each window with enough lines has on its own at the chosen scale. */
  windowOffsets: number[]
  /** Where those windows start, in the same order. */
  windowStarts: number[]
  /** Windows whose own best offset is within AGREE_SECONDS of the joint one. */
  agree: number
}

/** Smallest confidence and margin at which an alignment is used. */
export const MIN_CONFIDENCE = 5
export const MIN_MARGIN = 1.1
/** Windows agree when their own best offsets are this close to the joint one. */
export const AGREE_SECONDS = 0.5

/** Windows that must agree on an alignment for it to be used, out of `voting`. */
export function agreementNeeded(voting: number): number {
  return Math.max(voting >= 4 ? 3 : 2, Math.ceil(voting * 0.3))
}

/**
 * Whether an alignment can be used. Above all, separate windows (minutes apart) must agree on it on their
 * own: a subtitle for something else matches each window somewhere, but at a different place each time (the
 * odds of three random minutes landing within a second of each other are about one in a hundred thousand).
 * So two windows must agree, three once four or more have been heard, and never fewer than 30 % of them:
 * minutes of music or silence that match nothing don't count against it.
 */
export const acceptable = (a: Alignment | null): a is Alignment =>
  !!a && a.confidence >= MIN_CONFIDENCE && a.margin >= MIN_MARGIN && a.agree >= agreementNeeded(a.windowOffsets.length)

/** Video time of a subtitle time under an alignment. */
export const toVideoTime = (a: { scale: number; offset: number }, s: number) => (s - a.offset) / a.scale

// ── Speech in the sound ─────────────────────────────────────────────

/**
 * How much talking there is in each 20 ms of mono PCM (a relative measure).
 * The sound should already be the voice band of the dialogue channel (FFmpeg
 * does that while decoding).
 *
 * Talking makes the level rise and fall with every syllable, 3–6 times a
 * second; music, rain and engines hold a level. So what's measured is how far
 * the level (in dB, every 10 ms) swings around its own average over the
 * surrounding second. On Tears of Steel this follows the subtitle lines about
 * six times as closely as loudness does (correlation 0.55 against 0.09),
 * because the film's score is as loud as its dialogue.
 */
export function speechActivity(samples: Int16Array, sampleRate: number): Float32Array {
  return activityFromLevels(frameLevels(samples, sampleRate))
}

/** The level of every 10 ms of 16-bit PCM, in dB of its mean square (+1, so silence is 0). */
export function frameLevels(samples: Int16Array, sampleRate: number): Float32Array {
  const frame = Math.round(sampleRate / 100)
  const count = Math.floor(samples.length / frame)
  const level = new Float32Array(count)
  for (let f = 0; f < count; f++) {
    let sum = 0
    for (let i = f * frame, end = i + frame; i < end; i++) sum += samples[i] * samples[i]
    level[f] = 10 * Math.log10(sum / frame + 1)
  }
  return level
}

/**
 * `speechActivity` from levels already measured every 10 ms (the iOS app gets them from its players as they
 * decode): how far each swings around the surrounding second, two levels to a bin.
 */
export function activityFromLevels(level: Float32Array): Float32Array {
  const base = average(level, 50) // ±0.5 s
  const swing = average(level.map((v, i) => Math.abs(v - base[i])), 25) // ±0.25 s
  const out = new Float32Array(level.length >> 1)
  for (let i = 0; i < out.length; i++) out[i] = (swing[2 * i] + swing[2 * i + 1]) / 2
  return out
}

/** Centred moving average over `n` values either side. */
function average(x: Float32Array, n: number): Float32Array {
  const sums = new Float64Array(x.length + 1)
  for (let i = 0; i < x.length; i++) sums[i + 1] = sums[i] + x[i]
  const out = new Float32Array(x.length)
  for (let i = 0; i < x.length; i++) {
    const a = Math.max(0, i - n), b = Math.min(x.length, i + n + 1)
    out[i] = (sums[b] - sums[a]) / (b - a)
  }
  return out
}

/** A window of subtitle lines (the file's own track) as activity, 1 inside a line. */
export function lineActivity(spans: Span[], start: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE))
  for (const s of spans) {
    const a = Math.max(0, Math.round((s.start - start) * RATE))
    const b = Math.min(out.length, Math.round((s.end - start) * RATE))
    for (let i = a; i < b; i++) out[i] = 1
  }
  return out
}

// ── Alignment ───────────────────────────────────────────────────────

/**
 * The scale and offset that best line `cues` (subtitle times) up with the
 * reference windows, or null when there's nothing to compare. Whether it's
 * good enough to use is `acceptable`'s call.
 */
export async function align(windows: RefWindow[], cues: Span[], opts: AlignOptions): Promise<Alignment | null> {
  const lags = Math.round(opts.maxShift * RATE)
  const usable = windows.map(w => ({ w, r: standardize(w.values) })).filter((x): x is { w: RefWindow; r: Float64Array } => !!x.r)
  if (!usable.length || cues.length < 5) return null
  const sorted = [...cues].sort((a, b) => a.start - b.start)
  // Each window's reference spectrum is the same for every scale.
  const prepared = usable.map(({ w, r }) => {
    const size = nextPow2(r.length + 2 * lags + 1)
    const re = new Float64Array(size), im = new Float64Array(size)
    re.set(r)
    fft(re, im, false)
    return { w, n: r.length, size, re, im }
  })
  const tried: { ratio: Ratio; total: Float64Array; perWindow: Float64Array[]; peak: number; score: number }[] = []
  for (const ratio of possibleRatios(opts.ratios, opts.videoFps)) {
    // Main serves the video too: give it the event loop between speeds (each takes tens of milliseconds).
    await new Promise(resolve => setImmediate(resolve))
    const total = new Float64Array(2 * lags + 1)
    const perWindow = prepared.map(p => {
      const corr = correlate(p, sorted, ratio.scale, lags)
      for (let j = 0; j < total.length; j++) total[j] += corr[j]
      return corr
    })
    const peak = argmax(total)
    // Another speed has to beat "same speed" clearly to be believed.
    tried.push({ ratio, total, perWindow, peak, score: total[peak] * (ratio.scale === 1 ? 1 : SPEED_PRIOR) })
  }
  const best = tried.reduce((a, b) => (b.score > a.score ? b : a))
  const { confidence, margin } = peakQuality(best.total, best.peak)
  // corr[j]: the line at video time v + (j - lags) / RATE (in the subtitle's time scaled back) matches the reference at v.
  const offsetOf = (j: number) => best.ratio.scale * ((j - lags) / RATE)
  const scale = best.ratio.scale
  const offset = scale * (refine(usable.map(x => x.w), sorted, scale, best.peak - lags) / RATE)
  const windowOffsets = best.perWindow.map(c => +offsetOf(argmax(c)).toFixed(2))
  // Only windows the subtitle has a few lines in can vote: in a quiet minute any offset fits.
  const voting = prepared.map((p, k) => {
    const from = p.w.start, to = p.w.start + p.n / RATE
    let lines = 0
    for (const c of sorted) { const v = (c.start - offset) / scale; if (v >= from && v < to) lines++ }
    return { lines, offset: windowOffsets[k], start: p.w.start }
  }).filter(x => x.lines >= MIN_VOTING_LINES)
  return {
    scale,
    offset,
    label: best.ratio.label,
    confidence,
    margin,
    windowOffsets: voting.map(x => x.offset),
    windowStarts: voting.map(x => x.start),
    agree: voting.filter(x => Math.abs(x.offset - offset) < AGREE_SECONDS).length
  }
}

// ── Timing by part of the file ──────────────────────────────────────

/**
 * One timing for part of the file. Usually there's one for all of it; a subtitle made for a different cut
 * (a scene added or removed) needs another from the cut on.
 */
export interface Anchor {
  scale: number
  offset: number
  label: string
  /** Starts of the windows that agree with it: it applies to the lines nearest them. */
  windows: number[]
  /** Found from two minutes side by side only, where the timing for the whole file didn't fit. */
  local: boolean
}

/** Most timings one subtitle is split into. */
const MAX_PARTS = 3
/**
 * Whether `members` windows that agree with each other make a timing that can be used (`first`: the first part).
 *
 * Two minutes side by side see the same stretch of the subtitle, so they aren't independent: a subtitle for
 * something else fits both now and then (5 of 600 made-up ones), and neither confidence nor how closely they
 * agree tells those apart from right ones. Two are still enough for the first timing (it's replaced as soon as
 * minutes elsewhere agree on another), but another part of a subtitle that already has a timing needs three.
 */
function trustworthy(a: Alignment | null, members: number, first: boolean): a is Alignment {
  return acceptable(a) && a.agree >= 2 && (members >= 3 || first)
}

/**
 * The timings for a subtitle, from every window heard. Windows are grouped by the timing they agree on (they
 * needn't be side by side): the largest group gives the timing for the whole file, with its speed; three or
 * more windows left over that agree among themselves (a subtitle made for a different cut: a scene added or
 * removed) give another, at the same speed, up to MAX_PARTS. Each group is lined up again on its own windows,
 * and has to pass on its own. `global` is the first alignment over everything, for the log.
 */
export async function anchorsFor(windows: RefWindow[], cues: Span[], opts: AlignOptions): Promise<{ global: Alignment | null; anchors: Anchor[] }> {
  const anchors: Anchor[] = []
  let global: Alignment | null = null
  let remaining = windows
  let ratios: Ratio[] = opts.ratios
  for (let round = 0; round < MAX_PARTS && remaining.length >= 2; round++) {
    const a = await align(remaining, cues, { ...opts, ratios })
    if (round === 0) global = a
    if (!a) break
    const members = a.windowStarts.filter((_, i) => Math.abs(a.windowOffsets[i] - a.offset) < AGREE_SECONDS)
    if (members.length < 2) break
    // The group on its own: its timing, and whether it holds up without the others.
    const group = remaining.filter(w => members.includes(w.start))
    const fit = await align(group, cues, { ...opts, ratios: [{ scale: a.scale, label: a.label }] })
    if (!trustworthy(fit, members.length, round === 0)) break
    anchors.push({ scale: fit.scale, offset: fit.offset, label: fit.label, windows: members, local: round > 0 })
    // Later parts run at the same speed: a cut moves lines, it doesn't change their speed.
    ratios = [{ scale: fit.scale, label: fit.label }]
    // Windows with too few lines to vote can't start a part of their own either.
    const voting = new Set(a.windowStarts)
    remaining = remaining.filter(w => voting.has(w.start) && !members.includes(w.start))
  }
  return { global, anchors }
}

/**
 * The timing for the line at subtitle time `s`: the one whose windows are nearest the line (each judged where
 * it would put the line). With one timing, that one. `length` is the windows' length in seconds.
 */
export function anchorFor(anchors: Anchor[], s: number, length: number): Anchor {
  let best = anchors[0], bestDistance = Infinity
  for (const a of anchors) {
    const v = toVideoTime(a, s)
    let distance = Infinity
    for (const w of a.windows) distance = Math.min(distance, v < w ? w - v : v > w + length ? v - w - length : 0)
    // Ties go to the earlier one (the whole file's timing is first).
    if (distance < bestDistance) { best = a; bestDistance = distance }
  }
  return best
}

/** A speed other than 1 must score this much better than the best at speed 1. */
const SPEED_PRIOR = 0.97

/**
 * The speed changes that can happen on a video at `fps` (25 → 23.976 on a 23.976 fps file, 25 → 24 on a
 * 24 fps one). Their neighbours differ by 0.1 %, too little to tell apart from a few minutes of a short file,
 * yet 7 s by the end of a two-hour film. Every one when the frame rate is unknown or unusual.
 */
function possibleRatios(ratios: Ratio[], fps: number | null | undefined): Ratio[] {
  if (!fps) return ratios
  const fitting = ratios.filter(r => !r.on || r.on.some(f => Math.abs(f / fps - 1) < 0.0003))
  return fitting.length > 1 ? fitting : ratios
}
/** Lines a window needs (at the match found) to have a say in whether windows agree. */
const MIN_VOTING_LINES = 4

/** Bins either side of the coarse match searched by `refine` (0.6 s). */
const REFINE_BINS = 30
/** Rising-edge spread: line starts count within ±100 ms of a rise in the reference. */
const EDGE_BINS = 5

/**
 * The lag (in bins) near `coarse` where line starts best meet the moments
 * talking starts. Matching whole lines leaves a few tenths of a second of
 * slack, because a line stays up after its words end; starts don't.
 */
function refine(windows: RefWindow[], cues: Span[], scale: number, coarse: number): number {
  const rises = windows.map(w => {
    const v = w.values
    const out = new Float32Array(v.length)
    for (let i = EDGE_BINS; i < v.length; i++) out[i] = Math.max(0, v[i] - v[i - EDGE_BINS])
    return out
  })
  let bestLag = coarse, bestScore = -Infinity
  for (let lag = coarse - REFINE_BINS; lag <= coarse + REFINE_BINS; lag++) {
    let score = 0
    windows.forEach((w, k) => {
      const rise = rises[k]
      for (const c of cues) {
        // The line starting at subtitle time c.start shows at video time c.start / scale - lag / RATE.
        const at = Math.round((c.start / scale - w.start) * RATE) - lag
        if (at < -EDGE_BINS || at >= rise.length + EDGE_BINS) continue
        for (let t = -EDGE_BINS; t <= EDGE_BINS; t++) {
          const i = at + t
          if (i >= 0 && i < rise.length) score += rise[i] * (1 - Math.abs(t) / (EDGE_BINS + 1))
        }
      }
    })
    // Ties go to the lag closest to the coarse match.
    if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && Math.abs(lag - coarse) < Math.abs(bestLag - coarse))) {
      bestScore = score
      bestLag = lag
    }
  }
  return bestLag
}

/** corr[j] = Σ ref[n] · line(start + n/RATE + (j - lags)/RATE), lines mapped to video time by 1/scale. */
function correlate(p: { w: RefWindow; n: number; size: number; re: Float64Array; im: Float64Array }, cues: Span[], scale: number, lags: number): Float64Array {
  const from = p.w.start - lags / RATE
  const length = p.n + 2 * lags
  const qr = new Float64Array(p.size), qi = new Float64Array(p.size)
  const to = from + length / RATE
  for (const c of cues) {
    const a = c.start / scale, b = c.end / scale
    if (b < from) continue
    if (a > to) break
    const i0 = Math.max(0, Math.round((a - from) * RATE)), i1 = Math.min(length, Math.round((b - from) * RATE))
    for (let i = i0; i < i1; i++) qr[i] = 1
  }
  fft(qr, qi, false)
  // conj(R) · Q
  for (let k = 0; k < p.size; k++) {
    const ar = p.re[k], ai = -p.im[k], br = qr[k], bi = qi[k]
    qr[k] = ar * br - ai * bi
    qi[k] = ar * bi + ai * br
  }
  fft(qr, qi, true)
  return qr.slice(0, 2 * lags + 1)
}

/** How clearly `peak` stands out: robust z-score, and its ratio over the best value more than 2 s away. */
function peakQuality(x: Float64Array, peak: number): { confidence: number; margin: number } {
  const away = 2 * RATE
  const rest: number[] = []
  let second = -Infinity
  for (let j = 0; j < x.length; j++) {
    if (Math.abs(j - peak) <= away) continue
    rest.push(x[j])
    if (x[j] > second) second = x[j]
  }
  if (!rest.length) return { confidence: 0, margin: 1 }
  rest.sort((a, b) => a - b)
  const median = rest[rest.length >> 1]
  const mad = rest.map(v => Math.abs(v - median)).sort((a, b) => a - b)[rest.length >> 1] * 1.4826 || 1e-9
  const lift = x[peak] - median
  return { confidence: lift / mad, margin: second - median > 0 ? lift / (second - median) : Infinity }
}

function standardize(values: Float32Array): Float64Array | null {
  const n = values.length
  if (n < RATE * 10) return null
  let mean = 0
  for (let i = 0; i < n; i++) mean += values[i]
  mean /= n
  let variance = 0
  for (let i = 0; i < n; i++) variance += (values[i] - mean) ** 2
  const sd = Math.sqrt(variance / n)
  if (sd < 1e-3) return null
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) out[i] = (values[i] - mean) / sd
  return out
}

function argmax(x: Float64Array): number {
  let at = 0
  for (let i = 1; i < x.length; i++) if (x[i] > x[at]) at = i
  return at
}

const nextPow2 = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(2, n)))

/** In-place radix-2 FFT (the inverse divides by the length). */
function fft(re: Float64Array, im: Float64Array, inverse: boolean) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t
      t = im[i]; im[i] = im[j]; im[j] = t
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / len
    const wr = Math.cos(angle), wi = Math.sin(angle)
    const half = len >> 1
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr
        re[b] = re[a] - tr; im[b] = im[a] - ti
        re[a] += tr; im[a] += ti
        const next = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = next
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n }
}
