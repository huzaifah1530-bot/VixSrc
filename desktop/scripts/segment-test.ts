// Segment fingerprinting end to end: records a part of one video, finds it in
// another, and checks it isn't "found" where it isn't. Needs the bundled FFmpeg
// and two test videos (see segment-test usage below).
//   npm run test:segments -- <dir with epA.mp4 (intro at 30–70 s), epB.mp4 (intro at 55–95 s), a1.mp4 (no intro)>
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { AutoSkipTracker, mergeRecorded } from '../src/shared/introSkip'
import {
  AudioFingerprinter, SegmentScanner, buildPrint, decodePrint, encodePrint, printHasAudio, printHasVisual, samplesFromFrames,
  type DetectionMethod
} from '../src/shared/segments'

const ffmpeg = process.env.VELA_FFMPEG ?? join(__dirname, '..', 'resources', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const dir = process.argv[2]
if (!dir) { console.error('usage: segment-test <dir>'); process.exit(2) }

function read(file: string, from: number, to: number) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-ss', String(from), '-t', String(to - from), '-i', join(dir, file)]
  const audio = spawnSync(ffmpeg, [...base, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { maxBuffer: 1 << 28 })
  const video = spawnSync(ffmpeg, [...base, '-an', '-map', '0:v:0', '-vf', 'fps=4,crop=iw*0.88:ih*0.84:iw*0.06:ih*0.08,scale=9:8:flags=area,format=gray', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { maxBuffer: 1 << 28 })
  const pcm = new Int16Array(audio.stdout.buffer.slice(audio.stdout.byteOffset, audio.stdout.byteOffset + audio.stdout.length - (audio.stdout.length % 2)))
  return { from, frames: samplesFromFrames(new Uint8Array(video.stdout), from), codes: new AudioFingerprinter(from).append(pcm) }
}

let failed = 0
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); if (!ok) failed++ }

// Record epA 30–70 s.
const rec = read('epA.mp4', 27, 71)
const print = buildPrint(rec.frames, rec.codes, 30, 70)
check('print has picture', printHasVisual(print), `${print.visualHi.length} frames`)
check('print has sound', printHasAudio(print), `${print.audioCodes.length} codes`)
const round = decodePrint(encodePrint(print))
check('print survives encode/decode', !!round && round.audioCodes.length === print.audioCodes.length && round.visualHi[5] === print.visualHi[5] && round.duration === 40)

function scan(file: string, method: DetectionMethod, length: number, confidence = 0.5) {
  const scanner = new SegmentScanner([{ id: 's', print, method, confidence }])
  for (let from = 0; from < length; from += 50) {
    const r = read(file, Math.max(0, from - 20), Math.min(length, from + 50))
    scanner.jump()
    const found = scanner.feed(r.frames, r.codes)
    if (found.length) return found[0].start
  }
  return null
}

for (const method of ['visual', 'audio', 'both'] as const) {
  const start = scan('epB.mp4', method, 115)
  check(`${method}: finds the intro in another episode (≈55 s)`, start !== null && Math.abs(start - 55) < 1.5, `found ${start?.toFixed(2)}`)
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
