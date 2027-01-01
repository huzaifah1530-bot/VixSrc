// Replaces desktop/src/main/media/ffmpeg.ts on Android (build/nodeShims.ts: a file here stands in for the desktop
// file at the same path). Same exports and types.
//
// There is no FFmpeg on Android, so `ffmpegDir()` is null, and every desktop module that asks takes the path it takes
// on a desktop install without FFmpeg: resolvers/torrentio.ts plays the file through the byte cache as it is, with
// third-party subtitles as they were downloaded (untimed). Tracks are read natively on Android (Media3 and
// MediaExtractor, a later phase), not through ffprobe.
import { planPlayback, type PlaybackPlan, type Probe, type ProbeStream } from '../../../../desktop/src/main/media/ffmpeg'

export type { PlaybackPlan, Probe, ProbeStream }

// `npm run typecheck` doesn't know about host/replace, so it checks the desktop ffmpeg.ts too (through this import and
// through torrentio.ts). Its `process.resourcesPath` is Electron's addition to Node's types, which aren't loaded here.
declare global {
  namespace NodeJS {
    interface Process { resourcesPath: string }
  }
}
// Pure: decides from a probe's answer, needs no FFmpeg. Nothing calls it on Android while `ffmpegDir()` is null.
export { planPlayback }

const MISSING = 'FFmpeg isn’t part of Vela on Android.'

/** Never a folder: FFmpeg isn't shipped on Android. */
export function ffmpegDir(): string | null {
  return null
}

/** Only called with a folder from `ffmpegDir()`, which is never one here. */
export const ffmpegBin = (_dir: string, _name: 'ffmpeg' | 'ffprobe'): string => {
  throw new Error(MISSING)
}

export function probe(_url: string): Promise<Probe> {
  return Promise.reject(new Error(MISSING))
}
