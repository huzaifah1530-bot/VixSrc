// Segment fingerprinting end to end: records a part of one video, finds it in
// another, and checks it isn't "found" where it isn't. Needs the bundled FFmpeg
// and two test videos (see segment-test usage below).
//   npm run test:segments -- <dir with epA.mp4 (intro at 30–70 s), epB.mp4 (intro at 55–95 s), a1.mp4 (no intro)>
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutoSkipTracker, mergeRecorded } from '../src/shared/introSkip'
import {
  AudioFingerprinter, PictureArea, SegmentScanner, THUMB_H, THUMB_W, audioCodesAtSpeeds, buildPrint, decodePrint, describeClosest,
  encodePrint, printHasAudio, printHasVisual, samplesFromFrames, type DetectionMethod
} from '../src/shared/segments'

const ffmpeg = process.env.VELA_FFMPEG ?? join(__dirname, '..', 'resources', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
// The folder with the test videos: the argument, else <temp>/vela-seg.
const dir = process.argv[2] ?? join(tmpdir(), 'vela-seg')
if (!existsSync(join(dir, 'epA.mp4'))) { console.error(`usage: segment-test <dir with epA.mp4, epB.mp4, a1.mp4> (looked in ${dir})`); process.exit(2) }

// Copies of epB as other streams carry the same episode, made once with the bundled FFmpeg.
const VARIANTS: Record<string, string[]> = {
  'epB_letterbox.mp4': ['-vf', 'pad=640:480:0:60:black'],
  'epB_pillarbox.mp4': ['-vf', 'pad=856:360:108:0:black'],
  'epB_boxed.mp4': ['-vf', 'scale=512:288,pad=640:360:64:36:black'],
  'epB_lowq.mp4': ['-vf', 'scale=256:144', '-b:v', '150k'],
  'epB_boxed_lowq.mp4': ['-vf', 'scale=320:180,pad=400:300:40:60:black', '-b:v', '200k'],
  'epB_pal.mp4': ['-vf', 'setpts=PTS*24/25', '-af', 'asetrate=44100*25/24,aresample=44100', '-r', '25'],
  'epB_tall.mp4': ['-vf', 'pad=640:640:0:140:black'],
  'epB_dvd.mp4': ['-vf', 'scale=480:270,pad=640:480:80:105:black,scale=480:360', '-b:v', '400k']
}
for (const [name, args] of Object.entries(VARIANTS)) {
  if (existsSync(join(dir, name))) continue
  console.log(`making ${name}…`)
  spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', join(dir, 'epB.mp4'), ...args,
    '-c:v', 'libopenh264', '-b:v', '1500k', '-c:a', 'aac', '-b:a', '96k', '-y', join(dir, name)])
}

function read(file: string, from: number, to: number) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', String(from), '-t', String(to - from), '-i', join(dir, file)]
  const audio = spawnSync(ffmpeg, [...base, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { maxBuffer: 1 << 28 })
  // The same filter as main/segments/reader.ts.
  const video = spawnSync(ffmpeg, [...base, '-an', '-map', '0:v:0', '-vf', `fps=4,scale=${THUMB_W}:${THUMB_H}:flags=area,format=gray`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { maxBuffer: 1 << 28 })
  const pcm = new Int16Array(audio.stdout.buffer.slice(audio.stdout.byteOffset, audio.stdout.byteOffset + audio.stdout.length - (audio.stdout.length % 2)))
  const area = areas.get(file) ?? new PictureArea()
  areas.set(file, area)
  return { from, frames: samplesFromFrames(new Uint8Array(video.stdout), from, 4, area), codes: new AudioFingerprinter(from).append(pcm), audio: audioCodesAtSpeeds(pcm, from) }
}
/** One per file, as the app keeps one per stream. */
const areas = new Map<string, PictureArea>()

let failed = 0
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++ }

// Record epA 30–70 s.
const rec = read('epA.mp4', 27, 71)
const print = buildPrint(rec.frames, rec.codes, 30, 70)
check('print has picture', printHasVisual(print), `${print.visualHi.length} frames`)
check('print has sound', printHasAudio(print), `${print.audioCodes.length} codes`)
const round = decodePrint(encodePrint(print))
check('print survives encode/decode', !!round && round.audioCodes.length === print.audioCodes.length && round.visualHi[5] === print.visualHi[5] && round.duration === 40)

let lastMiss = ''
let lastSpeed = 1
function scan(file: string, method: DetectionMethod, length: number, confidence = 0.5, using = print) {
  const scanner = new SegmentScanner([{ id: 's', print: using, method, confidence }])
  lastMiss = ''
  lastSpeed = 1
  for (let from = 0; from < length; from += 50) {
    const r = read(file, Math.max(0, from - 20), Math.min(length, from + 50))
    scanner.jump()
    const found = scanner.feed(r.frames, r.audio)
    if (found.length) { lastSpeed = found[0].speed; return found[0].start }
  }
  lastMiss = scanner.closest().map(describeClosest).join('; ')
  return null
}

for (const method of ['visual', 'audio', 'both'] as const) {
  const start = scan('epB.mp4', method, 115)
  check(`${method}: finds the intro in another episode (≈55 s)`, start !== null && Math.abs(start - 55) < 1.5, `found ${start?.toFixed(2)}`)
}
// The same episode as another stream would carry it: bars added, picture shrunk, low quality, PAL speed-up.
// Made above (VARIANTS); skipped if FFmpeg couldn't make one.
const variants: { file: string; expect: number; what: string }[] = [
  { file: 'epB_letterbox.mp4', expect: 55, what: 'with black bars above and below' },
  { file: 'epB_pillarbox.mp4', expect: 55, what: 'with black bars at the sides' },
  { file: 'epB_boxed.mp4', expect: 55, what: 'shrunk inside black bars on all sides' },
  { file: 'epB_lowq.mp4', expect: 55, what: 'at 144p and a low bitrate' },
  { file: 'epB_boxed_lowq.mp4', expect: 55, what: 'shrunk, letterboxed and low quality' },
  { file: 'epB_pal.mp4', expect: 55 * 24 / 25, what: 'sped up 4 % (PAL)' },
  { file: 'epB_tall.mp4', expect: 55, what: 'with black bars taking 44 % of the height' },
  { file: 'epB_dvd.mp4', expect: 55, what: 'shrunk into a 4:3 DVD-style frame at 360p' }
]
for (const v of variants) {
  if (!existsSync(join(dir, v.file))) { console.log(`SKIP  ${v.file} (not made)`); continue }
  for (const method of ['visual', 'audio', 'both'] as const) {
    const start = scan(v.file, method, 115)
    check(`${method}: finds it in a copy ${v.what} (≈${v.expect.toFixed(1)} s)`, start !== null && Math.abs(start - v.expect) < 1.5,
      start !== null ? `found ${start.toFixed(2)}${lastSpeed !== 1 ? ` at speed ${lastSpeed.toFixed(3)}` : ''}` : `not found: ${lastMiss}`)
  }
}
// The other way round: recorded from the letterboxed, low-quality copy, found in the clean episode.
if (existsSync(join(dir, 'epB_boxed_lowq.mp4'))) {
  const r = read('epB_boxed_lowq.mp4', 52, 96)
  const boxed = buildPrint(r.frames, r.codes, 55, 95)
  const start = scan('epA.mp4', 'visual', 100, 0.5, boxed)
  check('visual: a recording from the letterboxed low-quality copy finds the clean episode (≈30 s)', start !== null && Math.abs(start - 30) < 1.5,
    start !== null ? `found ${start.toFixed(2)}` : `not found: ${lastMiss}`)
}
// Recordings made before bars were detected (whole-frame hashes) still match.
{
  const r = read('epA.mp4', 27, 71)
  const kept = r.frames.filter(f => f.legacyInformative && f.time >= 30 && f.time <= 70)
  const old = { ...print, version: 1, visualTimes: Float32Array.from(kept, f => f.time - 30), visualHi: Uint32Array.from(kept, f => f.legacyHi), visualLo: Uint32Array.from(kept, f => f.legacyLo) }
  check('an old-style recording survives encode/decode as version 1', decodePrint(encodePrint(old))?.version === 1)
  const start = scan('epB.mp4', 'visual', 115, 0.5, old)
  check('visual: an old-style recording still finds the intro (≈55 s)', start !== null && Math.abs(start - 55) < 1.5,
    start !== null ? `found ${start.toFixed(2)}` : `not found: ${lastMiss}`)
}
for (const method of ['visual', 'audio'] as const) {
  const start = scan('epA.mp4', method, 100)
  check(`${method}: finds it again in its own episode (≈30 s)`, start !== null && Math.abs(start - 30) < 1.5, `found ${start?.toFixed(2)}`)
  const none = scan('a1.mp4', method, 30)
  check(`${method}: nothing found in a video without it`, none === null, `found ${none}`)
}
// Recorded segments against online skips, and automatic skipping of one.
{
  const online = [{ kind: 'intro' as const, start: 60, end: 150, source: 'skipdb' as const }, { kind: 'outro' as const, start: 1300, end: 1400, source: 'skipdb' as const }]
  const mine = [
    { kind: 'custom' as const, start: 62, end: 148, source: 'recorded' as const, label: 'Skip Opening', autoSkip: true },
    { kind: 'custom' as const, start: 600, end: 640, source: 'recorded' as const, label: 'Skip Recap' }
  ]
  check('without the fallback, only my segments', mergeRecorded(online, mine, false).length === 2 && mergeRecorded(online, mine, false).every(s => s.source === 'recorded'))
  const fb = mergeRecorded(online, mine, true)
  check('fallback: online first, mine fill the gaps', fb.length === 3 && fb[0].source === 'skipdb' && fb[1].label === 'Skip Recap', JSON.stringify(fb.map(s => s.label ?? s.kind)))
  const over = mergeRecorded(online, [{ ...mine[0], overridesOnline: true }], true)
  check('an overriding segment replaces the online skip in its stretch', over.some(s => s.label === 'Skip Opening') && !over.some(s => s.kind === 'intro'))
  const tracker = new AutoSkipTracker(new Set())
  const segs = [mine[0], mine[1]]
  check('auto-skips a custom segment set to auto when playback reaches it', tracker.step('e1', segs, 61.5, false, true) === null && tracker.step('e1', segs, 62.2, false, true) === 148)
  check('does not auto-skip it in a watch party guest', new AutoSkipTracker(new Set()).step('e2', segs, 62.1, false, false) === null)
  check('a segment not set to auto only offers the button', new AutoSkipTracker(new Set()).step('e3', [mine[1]], 600.5, true, true) === null)
}
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
