// Fingerprinting and matching for recorded segments, off the main thread:
// matching a 90-second recording against minutes of audio is real work.
import {
  AudioFingerprinter, PictureArea, SegmentScanner, audioCodesAtSpeeds, buildPrint, printHasAudio, printHasVisual, samplesFromFrames,
  type AudioCode, type DetectionMethod, type ScanClosest, type ScanFound, type ScanTarget, type SegmentPrint
} from '@shared/segments'

export interface Footage { from: number; pcm: Uint8Array | null; frames: Uint8Array | null; fps: number }

export type SegmentRequest =
  | { type: 'scan-start'; job: number; targets: { id: string; print: SegmentPrint; method: DetectionMethod; confidence: number }[] }
  | ({ type: 'scan-chunk'; job: number } & Footage)
  | ({ type: 'fingerprint'; job: number; start: number; end: number } & Footage)

export type SegmentResponse =
  | { type: 'chunk-done'; job: number; found: ScanFound[]; remaining: string[]; closest: ScanClosest[] }
  | { type: 'print'; job: number; print: SegmentPrint; hasVisual: boolean; hasAudio: boolean; informativeFrames: number }
  | { type: 'error'; job: number; message: string }

let scanner: SegmentScanner | null = null
let scanJob = -1
/** Where the picture is in the stream being scanned; kept across its reads. */
let scanArea = new PictureArea()

function pcmOf(f: Footage): Int16Array | null {
  if (!f.pcm || f.pcm.byteLength < 2) return null
  return new Int16Array(f.pcm.buffer, f.pcm.byteOffset, Math.floor(f.pcm.byteLength / 2))
}

self.onmessage = (event: MessageEvent<SegmentRequest>) => {
  const m = event.data
  try {
    if (m.type === 'scan-start') {
      scanner = new SegmentScanner(m.targets as ScanTarget[])
      scanJob = m.job
      scanArea = new PictureArea()
    } else if (m.type === 'scan-chunk') {
      if (!scanner || m.job !== scanJob) return
      scanner.jump()
      const frames = m.frames ? samplesFromFrames(m.frames, m.from, m.fps, scanArea) : []
      const samples = pcmOf(m)
      // Sound at every speed, so a PAL (4 % faster) copy is found too.
      const audio = samples ? audioCodesAtSpeeds(samples, m.from) : []
      const found = scanner.feed(frames, audio)
      const remaining = [...scanner.remaining]
      ;(self as unknown as Worker).postMessage({ type: 'chunk-done', job: m.job, found, remaining, closest: scanner.closest() } satisfies SegmentResponse)
    } else if (m.type === 'fingerprint') {
      const frames = m.frames ? samplesFromFrames(m.frames, m.from, m.fps, new PictureArea()) : []
      const samples = pcmOf(m)
      const codes: AudioCode[] = samples ? new AudioFingerprinter(m.from).append(samples) : []
      const print = buildPrint(frames, codes, m.start, m.end)
      ;(self as unknown as Worker).postMessage({
        type: 'print', job: m.job, print,
        hasVisual: printHasVisual(print), hasAudio: printHasAudio(print),
        informativeFrames: print.visualHi.length
      } satisfies SegmentResponse)
    }
  } catch (err) {
    ;(self as unknown as Worker).postMessage({ type: 'error', job: m.job, message: (err as Error).message } satisfies SegmentResponse)
  }
}
