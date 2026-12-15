// Fingerprinting and matching for recorded segments, off the main thread:
// matching a 90-second recording against minutes of audio is real work.
import {
  AudioFingerprinter, SegmentScanner, buildPrint, printHasAudio, printHasVisual, samplesFromFrames,
  type AudioCode, type DetectionMethod, type ScanTarget, type SegmentPrint
} from '@shared/segments'

export interface Footage { from: number; pcm: Uint8Array | null; frames: Uint8Array | null; fps: number }

export type SegmentRequest =
  | { type: 'scan-start'; job: number; targets: { id: string; print: SegmentPrint; method: DetectionMethod; confidence: number }[] }
  | ({ type: 'scan-chunk'; job: number } & Footage)
  | ({ type: 'fingerprint'; job: number; start: number; end: number } & Footage)

export type SegmentResponse =
  | { type: 'chunk-done'; job: number; found: { id: string; start: number }[]; remaining: string[] }
  | { type: 'print'; job: number; print: SegmentPrint; hasVisual: boolean; hasAudio: boolean; informativeFrames: number }
  | { type: 'error'; job: number; message: string }

let scanner: SegmentScanner | null = null
let scanJob = -1

function features(f: Footage) {
  const frames = f.frames ? samplesFromFrames(f.frames, f.from, f.fps) : []
  let codes: AudioCode[] = []
  if (f.pcm && f.pcm.byteLength >= 2) {
    const samples = new Int16Array(f.pcm.buffer, f.pcm.byteOffset, Math.floor(f.pcm.byteLength / 2))
    codes = new AudioFingerprinter(f.from).append(samples)
  }
  return { frames, codes }
}

self.onmessage = (event: MessageEvent<SegmentRequest>) => {
  const m = event.data
  try {
    if (m.type === 'scan-start') {
      scanner = new SegmentScanner(m.targets as ScanTarget[])
      scanJob = m.job
    } else if (m.type === 'scan-chunk') {
      if (!scanner || m.job !== scanJob) return
      scanner.jump()
      const { frames, codes } = features(m)
      const found = scanner.feed(frames, codes)
      const remaining = [...scanner.remaining]
      ;(self as unknown as Worker).postMessage({ type: 'chunk-done', job: m.job, found, remaining } satisfies SegmentResponse)
    } else if (m.type === 'fingerprint') {
      const { frames, codes } = features(m)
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
