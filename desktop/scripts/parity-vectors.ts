// Reference values for the iOS app's fingerprinting (Fingerprinters.swift), made by the desktop code that
// the iOS code must agree with (src/shared/segments.ts). Recordings and matches cross devices, so a picture
// hash or sound code that differs between the two apps quietly breaks matching.
//
//   npm run test:parity           regenerates ../ios/ParityTests/vectors.json and fails if it changed
//   npm run test:parity -- --write  writes the file (do this after changing segments.ts, and commit it)
//
// The iOS side (ios/ParityTests, run by .github/workflows/ios-parity.yml) feeds the same inputs through the
// Swift code and compares: picture bars and hashes exactly, sound codes to within a few flipped bits (the FFT
// differs, so a code bit that sits on a tie can flip).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AudioFingerprinter, hashThumb, PictureArea, THUMB_BYTES, THUMB_H, THUMB_W } from '../src/shared/segments'
import { airedEpisodesBy, airedSeasons, airedSeasonsBy, indexSchedule, isFutureDate, isOut } from '../src/shared/released'
import { pickRecommended, seedsFrom, watchedKeys, watchedTitles, type RecCandidate } from '../src/shared/recommended'
import { acceptable, activityFromLevels, align, anchorFor, anchorsFor, frameLevels, RATE, RATIOS, toVideoTime } from '../src/main/subtitles/align'
import { budgetMbps, fitsConnection, parseSourceName, rateQuality, rateSpeed, recommendedOrder, type Network } from '../src/shared/sourceRating'

const FILE = join(__dirname, '..', '..', 'ios', 'ParityTests', 'vectors.json')

/** Small integer generator, so the inputs never depend on the platform's maths library. */
function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

// ── Picture ─────────────────────────────────────────────────────────────

type Layout = 'full' | 'letterbox' | 'pillarbox' | 'letterbox-subtitles'

/** One thumbnail: blocks of random brightness (a "scene" per seed), with black bars and some dark frames. */
function thumbnail(random: () => number, layout: Layout, dark: boolean): Uint8Array {
  const out = new Uint8Array(THUMB_BYTES)
  const blocks = new Uint8Array(16 * 12)
  for (let i = 0; i < blocks.length; i++) blocks[i] = 20 + Math.floor(random() * 215)
  for (let y = 0; y < THUMB_H; y++) {
    for (let x = 0; x < THUMB_W; x++) {
      const base = blocks[Math.floor(y / 4) * 16 + Math.floor(x / 4)]
      const noise = Math.floor(random() * 9) - 4
      out[y * THUMB_W + x] = dark ? 8 + Math.floor(random() * 12) : Math.max(0, Math.min(255, base + noise))
    }
  }
  const bar = (rows: [number, number] | null, columns: [number, number] | null) => {
    for (let y = 0; y < THUMB_H; y++) {
      for (let x = 0; x < THUMB_W; x++) {
        const inRows = rows && (y < rows[0] || y >= THUMB_H - rows[1])
        const inColumns = columns && (x < columns[0] || x >= THUMB_W - columns[1])
        if (inRows || inColumns) out[y * THUMB_W + x] = 16
      }
    }
  }
  if (layout === 'letterbox' || layout === 'letterbox-subtitles') bar([6, 6], null)
  if (layout === 'pillarbox') bar(null, [8, 8])
  if (layout === 'letterbox-subtitles') {
    // Burned-in subtitle pixels in the lower bar.
    for (let x = 14; x < 50; x += 2) { out[(THUMB_H - 4) * THUMB_W + x] = 220; out[(THUMB_H - 3) * THUMB_W + x] = 200 }
  }
  return out
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

function pictureCases() {
  const layouts: { name: string; layout: Layout; seed: number; darkEvery: number }[] = [
    { name: 'no bars', layout: 'full', seed: 11, darkEvery: 0 },
    { name: 'letterbox with dark scenes', layout: 'letterbox', seed: 22, darkEvery: 7 },
    { name: 'pillarbox', layout: 'pillarbox', seed: 33, darkEvery: 0 },
    { name: 'letterbox with burned-in subtitles', layout: 'letterbox-subtitles', seed: 44, darkEvery: 0 }
  ]
  return layouts.map(c => {
    const random = rng(c.seed)
    const area = new PictureArea()
    const frames = Array.from({ length: 20 }, (_, i) => {
      const thumb = thumbnail(random, c.layout, c.darkEvery > 0 && i % c.darkEvery === 3)
      const sample = hashThumb(thumb, i * 0.25, area)
      const bars = area.current()
      return {
        thumb: b64(thumb),
        bars: [bars.top, bars.bottom, bars.left, bars.right],
        hi: sample.hi, lo: sample.lo, informative: sample.informative,
        legacyHi: sample.legacyHi, legacyLo: sample.legacyLo, legacyInformative: sample.legacyInformative
      }
    })
    return { name: c.name, frames }
  })
}

// ── Sound ───────────────────────────────────────────────────────────────

/** A few seconds of 8 kHz sound: tones that sweep, a beat, and noise. Stored as exact float32 values. */
function soundCases() {
  const rate = 8000
  return [{ name: 'tones, beat and noise', seed: 5, seconds: 4, start: 12.5 }, { name: 'quieter, noisier', seed: 9, seconds: 4, start: 0 }].map((c, index) => {
    const random = rng(c.seed)
    const samples = new Float32Array(c.seconds * rate)
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate
      const tone = Math.sin(2 * Math.PI * (440 + 90 * t) * t) * 0.3 + Math.sin(2 * Math.PI * 1250 * t) * 0.15
      const beat = Math.sin(2 * Math.PI * 3 * t) > 0.6 ? Math.sin(2 * Math.PI * 700 * t) * 0.25 : 0
      const noise = (random() - 0.5) * (index === 0 ? 0.08 : 0.4)
      samples[i] = Math.fround(tone * (index === 0 ? 1 : 0.5) + beat + noise)
    }
    const codes = new AudioFingerprinter(c.start).append(samples)
    return {
      name: c.name, start: c.start, rate,
      samples: b64(new Uint8Array(samples.buffer)),
      codes: codes.map(x => ({ time: x.time, code: x.code }))
    }
  })
}

// ── Caption timing ───────────────────────────────────────────────────
/**
 * Third-party subtitle timing (src/main/subtitles/align.ts): levels and speech activity of some sound, and the
 * offset and speed found for made-up dialogue moved and stretched the ways other releases are.
 */
async function subsyncCases() {
  // Sound: 16-bit PCM at 8 and 48 kHz, "syllables" over noise.
  const sound = [{ rate: 8000, seed: 3 }, { rate: 48000, seed: 4 }].map(c => {
    const random = rng(c.seed)
    const pcm = new Int16Array(c.rate * (c.rate > 10000 ? 2 : 6))
    for (let i = 0; i < pcm.length; i++) {
      const t = i / c.rate
      const syllable = Math.abs(Math.sin(Math.PI * 4 * t)) * (Math.floor(t) % 2 === 0 ? 1 : 0.1)
      pcm[i] = Math.round((random() - 0.5) * (600 + 14000 * syllable))
    }
    const levels = frameLevels(pcm, c.rate)
    return { rate: c.rate, samples: b64(new Uint8Array(pcm.buffer)), levels: b64(new Uint8Array(levels.buffer)), activity: b64(new Uint8Array(activityFromLevels(levels).buffer)) }
  })
  // Alignment: dialogue over a 45-minute episode, heard in four minutes.
  const random = rng(11)
  const spoken: { start: number; end: number }[] = []
  for (let t = 3; t < 2690; ) { const len = 0.8 + random() * 4.2; spoken.push({ start: t, end: t + len }); t += len + 0.3 + random() * 5.7 }
  const starts = [120, 810, 1485, 2160]
  const windows = starts.map(start => {
    const values = new Float32Array(60 * RATE)
    for (const s of spoken) for (let i = Math.max(0, Math.round((s.start - start) * RATE)); i < Math.min(values.length, Math.round((s.end - start) * RATE)); i++) values[i] = 1
    // Smooth it and add noise, so it looks like heard speech rather than lines.
    const out = new Float32Array(values.length)
    for (let i = 0; i < values.length; i++) {
      let sum = 0, n = 0
      for (let k = Math.max(0, i - 5); k <= Math.min(values.length - 1, i + 5); k++) { sum += values[k]; n++ }
      out[i] = sum / n + random() * 0.4
    }
    return { start, kind: 'speech' as const, values: out }
  })
  const film = 24000 / 1001
  const moves: { scale: number; offset: number; fps: number | null }[] = [
    { scale: 1, offset: 0, fps: null }, { scale: 1, offset: 4.2, fps: film }, { scale: 1000 / 1001, offset: -1, fps: film },
    { scale: film / 25, offset: 2, fps: film }, { scale: 24 / 25, offset: -3, fps: null }, { scale: 1001 / 1000, offset: 0.5, fps: 24 }
  ]
  const align_ = []
  for (const m of moves) {
    const cues = spoken.filter(() => random() > 0.1).map(s => ({ start: m.scale * (s.start - 0.1) + m.offset, end: m.scale * (s.end + 0.4) + m.offset }))
    const a = await align(windows, cues, { maxShift: 300, ratios: RATIOS, videoFps: m.fps })
    align_.push({ cues: cues.map(c => [c.start, c.end]), fps: m.fps, scale: a!.scale, offset: a!.offset, agree: a!.agree, voting: a!.windowOffsets.length, acceptable: acceptable(a), confidence: a!.confidence })
  }
  // A different cut: 5 s more from a scene at 1700 s. Heard: two minutes at the start, some far ones, then after a
  // seek to 2160 s two pairs (closer together, since nothing fitted there).
  const cutStarts = [120, 180, 810, 1485, 1545, 2160, 2220, 2280]
  const cutWindows = cutStarts.map(start => {
    const values = new Float32Array(60 * RATE)
    for (const s of spoken) for (let i = Math.max(0, Math.round((s.start - start) * RATE)); i < Math.min(values.length, Math.round((s.end - start) * RATE)); i++) values[i] = 1
    const out = new Float32Array(values.length)
    for (let i = 0; i < values.length; i++) {
      let sum = 0, n = 0
      for (let k = Math.max(0, i - 5); k <= Math.min(values.length - 1, i + 5); k++) { sum += values[k]; n++ }
      out[i] = sum / n + random() * 0.4
    }
    return { start, kind: 'speech' as const, values: out }
  })
  const cutCues = spoken.filter(() => random() > 0.1).map(s => {
    const d = s.start >= 1700 ? 5 : 0
    return { start: s.start - 0.1 + d, end: s.end + 0.4 + d }
  })
  const cut = await anchorsFor(cutWindows, cutCues, { maxShift: 300, ratios: RATIOS, videoFps: film })
  const parts = {
    windows: cutWindows.map(w => ({ start: w.start, values: b64(new Uint8Array(w.values.buffer)) })),
    cues: cutCues.map(c => [c.start, c.end]),
    fps: film,
    anchors: cut.anchors.map(a => ({ scale: a.scale, offset: a.offset, local: a.local, windows: a.windows })),
    // Where some lines land (subtitle time → video time).
    probes: [300, 1600, 1650, 1800, 2000, 2300, 2600].map(v => { const s = v >= 1700 ? v + 5 : v; return [s, toVideoTime(anchorFor(cut.anchors, s, 60), s)] })
  }

  // A subtitle for something else, which must not be used.
  const other = Array.from({ length: 400 }, () => { const s = random() * 2600; return [s, s + 1 + random() * 3] })
  const none = await align(windows, other.map(([start, end]) => ({ start, end })), { maxShift: 300, ratios: RATIOS })
  align_.push({ cues: other, fps: null, scale: none!.scale, offset: none!.offset, agree: none!.agree, voting: none!.windowOffsets.length, acceptable: acceptable(none), confidence: none!.confidence })
  return {
    sound,
    windows: windows.map(w => ({ start: w.start, values: b64(new Uint8Array(w.values.buffer)) })),
    align: align_,
    parts
  }
}

// ── Source ratings ───────────────────────────────────────────────────
/** The source list's ratings, connection estimate and recommended order (src/shared/sourceRating.ts). */
function ratingCases() {
  const names = [
    '4K HDR · BluRay · HEVC · DDP · 12.4 GB · Multi-language', '4K · WEB-DL · HEVC · AAC · 9 GB', '1080p · BluRay · H.264 · AAC · 8 GB',
    '1080p · WEB-DL · HEVC · DDP · 2 GB', '1080p · HDTV · H.264 · 3 GB', '1080p · DVDRip · AV1', '720p · WEB-DL · H.264 · AAC · 1 GB',
    '720p · BluRay · H.264', '480p · BluRay · H.264 · 700 MB', 'Unknown quality', '1080p · WEB · H.264 · Opus · 4.5 GB'
  ]
  const bitrates: (number | null)[] = [null, 0.5, 2, 3.5, 4, 4.01, 6, 8, 9, 15, 15.5, 24, 40]
  const quality = names.flatMap(name => bitrates.map(mbps => {
    const r = rateQuality(parseSourceName(name), mbps)
    return { name, mbps, level: r.level, estimated: r.estimated }
  }))
  const parsed = names.map(name => ({ name, facts: parseSourceName(name) }))
  const networks: Network[] = ['wifi', 'cellular', 'lowdata']
  const speedRates = [0, 0.5, 1.5, 1.51, 2, 3, 3.01, 4, 5, 5.01, 8, 10, 10.01, 15, 20, 30, 30.01, 40]
  const speed = networks.flatMap(network => [null, ...speedRates].map(mbps => ({ network, mbps, level: rateSpeed(mbps, network) })))
  const budget = networks.map(network => ({ network, budget: budgetMbps(network) }))
  const fitCases: (number | null)[] = [null, 0, 1, 2, 2.01, 3, 5.4, 9.99, 10, 10.01, 40]
  const fits = networks.flatMap(network => fitCases.map(mbps => ({ mbps, network, fits: fitsConnection(mbps, network) })))
  const files = [
    { name: '4K · BluRay · HEVC · AAC · 20 GB', mbps: 24, preferred: true }, { name: '4K HDR · WEB-DL · HEVC · AAC', mbps: 12 },
    { name: '1080p · BluRay · H.264 · AAC · 8 GB', mbps: 9 }, { name: '1080p · WEB-DL · HEVC · DDP · 2 GB', mbps: 3.5 },
    { name: '1080p · WEB-DL · H.264 · AAC', mbps: 3.5, preferred: true }, { name: '720p · WEB-DL · H.264 · 1 GB', mbps: 2 },
    { name: '1080p · WEB-DL · H.264 · 4 GB', mbps: 5, capped: true }, { name: '1080p · WEB · H.264', mbps: null },
  ]
  const more = [
    { name: '1080p · WEB-DL · HEVC · HDR · 6 GB', mbps: 7 }, { name: '4K · WEB-DL · AV1 · 7 GB', mbps: 8 },
    { name: '4K HDR · BluRay · HEVC · 30 GB', mbps: 30 }, { name: '720p · WEB-DL · HEVC HDR', mbps: 2.5 }
  ]
  const all = [...files, ...more]
  const order = networks.flatMap(network => [false, true].map(hdrDisplay => ({
    network, hdrDisplay, order: recommendedOrder(all, { network, hdrDisplay })
  })))
  return { parsed, quality, speed, budget, fits, files: all, order }
}
// ── What is out yet ──────────────────────────────────────────────────
/** Which titles, seasons and episodes are hidden as "not out yet" (src/shared/released.ts), on a fixed day. */
function releasedCases() {
  const today = '2026-06-15'
  const dates: (string | null)[] = ['2026-06-16', '2026-06-15', '2026-06-14', '2027-01-01', '', null, '2027', '2026-6-15', 'abcd-ef-gh', '2026-06-15T00:00']
  const titles: [string | null, string | null][] = [['2026-12-25', null], [null, '2026-07-01'], ['2020-01-01', null], ['', '2026-07-01'], ['', '2020-01-01'], [null, null], ['2026-06-15', null], ['2026-06-16', '2020-01-01']]
  const season = (number: number, count: number, air: string | null) => ({ number, count, air })
  const shows: { seasons: ReturnType<typeof season>[]; last: { season: number; episode: number } | null }[] = [
    { seasons: [season(1, 10, '2024-01-01'), season(2, 8, '2026-09-01')], last: null },
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], last: { season: 2, episode: 6 } },
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, null), season(3, 10, null)], last: { season: 2, episode: 10 } },
    { seasons: [season(0, 3, null), season(1, 10, '2024-01-01')], last: { season: 0, episode: 1 } },
    { seasons: [season(1, 22, null), season(2, 22, '1999-01-01')], last: null },
    { seasons: [season(1, 4, '2026-06-15'), season(2, 4, '2026-06-16')], last: { season: 1, episode: 9 } },
  ]
  // TVmaze's dates (the show is open): they decide which episodes are out, TMDB's rule covers what they don't.
  const weekly = (seasonNumber: number, first: string, count: number) => Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(+first.slice(0, 4), +first.slice(5, 7) - 1, +first.slice(8, 10) + 7 * i))
    return { season: seasonNumber, number: i + 1, airdate: d.toISOString().slice(0, 10) }
  })
  type Dated = { season: number; number: number; airdate: string }
  const scheduled: { seasons: ReturnType<typeof season>[]; last: { season: number; episode: number } | null; schedule: Dated[] }[] = [
    // Streaming-first: TMDB's last aired is E8, TVmaze has E9 out today.
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-04-26')], last: { season: 2, episode: 8 }, schedule: weekly(2, '2026-04-20', 10) },
    // TVmaze dates it later than TMDB does.
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], last: { season: 2, episode: 6 }, schedule: weekly(2, '2026-06-10', 10) },
    // TVmaze knows one episode; the rest follow TMDB.
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], last: { season: 2, episode: 6 }, schedule: [{ season: 2, number: 9, airdate: '2026-06-15' }] },
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], last: { season: 2, episode: 6 }, schedule: [{ season: 2, number: 9, airdate: '2026-07-01' }] },
    // A season TMDB dates for later starts when TVmaze says so, and stays hidden when TVmaze dates every episode later.
    { seasons: [season(1, 10, '2024-01-01'), season(3, 8, '2026-06-17')], last: null, schedule: weekly(3, '2026-06-15', 8) },
    { seasons: [season(1, 10, '2024-01-01'), season(3, 8, '2026-06-01')], last: null, schedule: weekly(3, '2026-06-16', 8) },
    // Never more than TMDB lists; specials untouched.
    { seasons: [season(0, 3, null), season(1, 10, '2020-01-01')], last: null, schedule: weekly(1, '2020-01-01', 12) },
    // Nothing from TVmaze: exactly TMDB's answer.
    { seasons: [season(1, 10, '2024-01-01'), season(2, 10, '2026-05-01')], last: { season: 2, episode: 6 }, schedule: [] },
  ]
  const asSeasons = (s: { seasons: ReturnType<typeof season>[] }) => s.seasons.map(x => ({ season_number: x.number, episode_count: x.count, air_date: x.air }))
  const episodeCases: { season: number; schedule: Dated[]; episodes: { number: number; air: string | null }[] }[] = [
    { season: 2, schedule: weekly(2, '2026-04-20', 10), episodes: Array.from({ length: 10 }, (_, i) => ({ number: i + 1, air: weekly(2, '2026-04-22', 10)[i].airdate })) },
    { season: 2, schedule: [{ season: 2, number: 3, airdate: '2026-06-20' }], episodes: [{ number: 1, air: '2026-06-01' }, { number: 2, air: '2026-06-22' }, { number: 3, air: '2026-06-01' }, { number: 4, air: null }, { number: 5, air: '' }] },
    { season: 2, schedule: [{ season: 1, number: 1, airdate: '2030-01-01' }], episodes: [{ number: 1, air: '2026-06-01' }, { number: 2, air: '2026-06-22' }] },
    { season: 2, schedule: [], episodes: [{ number: 1, air: '2026-06-01' }, { number: 2, air: '2026-06-22' }] },
  ]
  return {
    today,
    scheduledSeasons: scheduled.map(s => ({
      ...s,
      aired: airedSeasonsBy(asSeasons(s), s.last ? { season_number: s.last.season, episode_number: s.last.episode } : null, indexSchedule(s.schedule), today)
        .map(x => [x.season_number, x.episode_count]),
    })),
    scheduledEpisodes: episodeCases.map(c => ({
      ...c,
      out: airedEpisodesBy(c.episodes.map(e => ({ season_number: c.season, episode_number: e.number, air_date: e.air })), indexSchedule(c.schedule), today).map(e => e.episode_number),
    })),
    future: dates.map(date => ({ date, future: isFutureDate(date, today) })),
    out: titles.map(([release, first]) => ({ release, first, out: isOut({ release_date: release, first_air_date: first }, today) })),
    seasons: shows.map(s => ({
      ...s,
      aired: airedSeasons(s.seasons.map(x => ({ season_number: x.number, episode_count: x.count, air_date: x.air })), s.last ? { season_number: s.last.season, episode_number: s.last.episode } : null, today)
        .map(x => [x.season_number, x.episode_count]),
    })),
  }
}// ── Recommended for you ──────────────────────────────────────────────
/** The home row's seeds, watched titles and ten picks (src/shared/recommended.ts). */
function recommendedCases() {
  const k = (type: 'movie' | 'tv', id: number) => `${type}:${id}`
  const w = (key: string, strength: number, at = 0) => ({ key, strength, at })
  const seedInputs = [
    { watched: [w(k('movie', 1), 1), w(k('tv', 2), 1)], favorites: [k('movie', 3), k('tv', 4)] },
    { watched: [w(k('movie', 1), 1), w(k('tv', 2), 1)], favorites: [k('tv', 2)] },
    { watched: Array.from({ length: 20 }, (_, i) => w(k(i % 2 ? 'tv' : 'movie', i), 1)), favorites: Array.from({ length: 12 }, (_, i) => k('movie', 100 + i)) },
    { watched: [w(k('movie', 1), 0.25), w(k('tv', 2), 1.5), w(k('movie', 5), 0.05)], favorites: [k('movie', 5)] },
    { watched: [], favorites: [] },
  ]
  const seeds = seedInputs.map(x => ({ ...x, seeds: seedsFrom(x.watched, x.favorites) }))
  const rec = (id: string, minutes: number, at: number, duration = 7200, completed = false) => ({ id, position: minutes * 60, duration, completed, at })
  const watchedInputs = [
    {
      records: [rec('movie:10', 90, 5), rec('tv:20:1:2', 30, 9), rec('tv:20:3:4', 30, 3), rec('junk', 90, 1), rec('tv', 90, 1), rec('person:5:1', 90, 1), rec('movie:', 90, 1), rec('tv:7:1:1', 0.9, 8)],
      anime: [] as string[],
    },
    {
      records: [rec('movie:1', 5, 1), rec('movie:2', 20, 2), rec('movie:3', 60, 3), rec('movie:4', 1, 4), rec('movie:5', 0.99, 5), rec('movie:6', 8, 6, 480, true)],
      anime: [] as string[],
    },
    {
      records: [rec('tv:1:1:1', 10, 1, 1440), rec('tv:2:1:1', 10, 2, 1440), rec('tv:2:1:2', 12, 3, 1440), rec('tv:3:1:1', 20, 4), rec('tv:3:1:2', 15, 5), rec('tv:3:1:3', 20, 6)],
      anime: ['tv:1', 'tv:2'],
    },
    {
      // The same episode twice counts once, by the most of it that was watched; a lighter second look doesn't move it up.
      records: [rec('tv:9:1:1', 20, 1), rec('tv:9:1:1', 20, 2), rec('tv:9:1:1', 3, 3), rec('movie:8', 30, 2)],
      anime: [] as string[],
    },
    { records: [], anime: [] as string[] },
  ]
  const watched = watchedInputs.map(x => ({ ...x, titles: watchedTitles(x.records, new Set(x.anime)), keys: [...watchedKeys(x.records)].sort() }))
  const item = (type: 'movie' | 'tv', id: number, popularity: number): RecCandidate => ({ key: k(type, id), type, popularity })
  const hand: { lists: { weight: number; items: RecCandidate[] }[]; exclude: string[]; limit: number }[] = [
    { lists: [{ weight: 2, items: [item('movie', 1, 10), item('movie', 2, 10), item('tv', 3, 10), item('tv', 4, 10)] }], exclude: [k('movie', 1), k('tv', 3)], limit: 10 },
    { lists: [{ weight: 2, items: [item('tv', 1, 10), item('movie', 2, 10), item('tv', 3, 10), item('movie', 4, 10)] }], exclude: [], limit: 10 },
    { lists: [{ weight: 2, items: [item('movie', 1, 10), item('movie', 2, 10), item('movie', 3, 10), item('movie', 4, 10), item('tv', 5, 10)] }], exclude: [], limit: 10 },
    { lists: [{ weight: 2, items: [item('movie', 1, 10), item('movie', 9, 10)] }, { weight: 1.5, items: [item('movie', 2, 10), item('movie', 9, 10)] }], exclude: [], limit: 10 },
    { lists: [{ weight: 1, items: [item('movie', 1, 5)] }, { weight: 1, items: [item('movie', 2, 50)] }, { weight: 1, items: [item('movie', 3, 50)] }], exclude: [], limit: 10 },
    { lists: [{ weight: 2, items: [item('movie', 1, 1), item('movie', 1, 1), item('tv', 2, 1)] }], exclude: [], limit: 10 },
    { lists: [], exclude: [], limit: 10 },
  ]
  // A busy one: eight seeds with twenty suggestions each out of sixty titles, and a history to leave out.
  const random = rng(77)
  const titles = Array.from({ length: 60 }, (_, i) => item(random() < 0.5 ? 'movie' : 'tv', i, Math.round(random() * 100)))
  const lists = seeds[2].seeds.map(s => ({ weight: s.weight, items: Array.from({ length: 20 }, () => titles[Math.floor(random() * titles.length)]) }))
  lists.push({ weight: 0.05, items: titles.slice(40) })
  const busy = { lists, exclude: titles.filter(() => random() < 0.15).map(t => t.key), limit: 10 }
  const picks = [...hand, busy].map(c => ({ ...c, picked: pickRecommended(c.lists, new Set(c.exclude), c.limit).map(i => i.key) }))
  return { seeds, watched, picks }
}async function main() {
const text = JSON.stringify({ thumbWidth: THUMB_W, thumbHeight: THUMB_H, picture: pictureCases(), sound: soundCases(), rating: ratingCases(), released: releasedCases(), recommended: recommendedCases(), subsync: await subsyncCases() })

if (process.argv.includes('--write')) {
  writeFileSync(FILE, text)
  console.log(`wrote ${FILE} (${(text.length / 1024).toFixed(0)} KB)`)
} else if (!existsSync(FILE) || readFileSync(FILE, 'utf8') !== text) {
  console.error('ios/ParityTests/vectors.json is out of date with src/shared/segments.ts. Run: npm run test:parity -- --write, then commit it.')
  process.exit(1)
} else {
  console.log('parity vectors match the committed file')
}
}
main()
