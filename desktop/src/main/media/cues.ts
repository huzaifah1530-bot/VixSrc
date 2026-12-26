// WebVTT text as FFmpeg writes it, read back in main: when a cue starts, and
// several partial reads of the same track merged into one file.
//
// FFmpeg leaves the hour out of a timestamp while it is zero ("05:12.345", not
// "00:05:12.345"; libavformat/webvttenc.c), so times are read with the hour
// optional. Requiring it once made every read look stuck for the first hour.

export const INCOMPLETE = 'NOTE vela-incomplete'

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/
const CUE_START = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->/g

/** Seconds in a WebVTT timestamp ("1:02:03.456" or "02:03.456"), or null. */
export function vttTime(stamp: string): number | null {
  const m = TIME.exec(stamp)
  if (!m) return null
  return (m[1] ? +m[1] * 3600 : 0) + +m[2] * 60 + +m[3] + +m[4] / 1000
}

/** Start time of the last cue in `text`, or null when it has none. */
export function lastCueStart(text: string): number | null {
  let last: number | null = null
  for (const m of text.matchAll(CUE_START)) last = (m[1] ? +m[1] * 3600 : 0) + +m[2] * 60 + +m[3] + +m[4] / 1000
  return last
}

/**
 * Cue blocks of several reads of one track, in order of the reads, each once.
 * A read still being written may end in the middle of a cue, so its last block
 * is left out unless the read is `done`.
 */
export function mergeCueBlocks(parts: { text: string; done: boolean }[]): string[] {
  const seen = new Set<string>()
  const cues: string[] = []
  for (const part of parts) {
    const blocks = part.text.replace(/\r\n?/g, '\n').split(/\n{2,}/)
    if (!part.done) blocks.pop()
    for (const b of blocks) {
      const block = b.trim()
      if (!block.includes('-->')) continue
      // The same cue read twice may carry a different identifier line.
      const key = block.replace(/^[^\n]*?(?=\d+:\d)/, '')
      if (!seen.has(key)) { seen.add(key); cues.push(block) }
    }
  }
  // Reads start at different places in the file, so put the cues back in time order.
  const start = (b: string) => vttTime(b.slice(0, b.indexOf('-->'))) ?? 0
  return cues.map((b, i) => ({ b, i, t: start(b) })).sort((x, y) => x.t - y.t || x.i - y.i).map(x => x.b)
}

/** A WebVTT file of `cues`, marked as still loading unless `complete`. */
export function vttFile(cues: string[], complete: boolean): string {
  return ['WEBVTT', ...cues, ...(complete ? [] : [INCOMPLETE]), ''].join('\n\n')
}
