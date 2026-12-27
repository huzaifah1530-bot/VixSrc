// Port of iOS WebVTT.swift — minimal parser for side-loaded subtitles.
export interface Cue { start: number; end: number; text: string }

function seconds(stamp: string): number | null {
  const parts = stamp.replace(',', '.').split(':')
  if (parts.length < 2 || parts.length > 3) return null
  let total = 0
  for (const p of parts) {
    const v = Number(p)
    if (Number.isNaN(v)) return null
    total = total * 60 + v
  }
  return total
}

export function parseVtt(text: string): Cue[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const cues: Cue[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('-->')) continue
    const [a, b = ''] = lines[i].split('-->')
    const start = seconds(a.trim()), end = seconds(b.trim().split(' ')[0] ?? '')
    if (start === null || end === null) continue
    const body: string[] = []
    while (i + 1 < lines.length && lines[i + 1].trim()) body.push(lines[++i])
    const clean = body.join('\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
      .trim()
    if (clean) cues.push({ start, end, text: clean })
  }
  return cues.sort((x, y) => x.start - y.start)
}

/** How main lined a third-party track up with the playing file (main/subtitles/sync.ts). */
export interface SubtitleSync {
  /** Seconds the lines moved at the start of the video (positive: later). */
  shift: number
  /** Why the speed changed ("made for 25 fps, video is 23.976"), or null at the same speed. */
  speed: string | null
  via: 'speech' | 'subtitles'
  /** Timings in use: more than one when the subtitle was made for a different cut. */
  parts: number
}

/** The timing main applied to a track where the viewer is, from its `NOTE vela-sync` line. */
export function subtitleSync(text: string): SubtitleSync | null {
  const m = /^NOTE vela-sync scale=([\d.]+) offset=(-?[\d.]+) via=(speech|subtitles)(?: parts=(\d+))?(?: speed=(.*))?$/m.exec(text)
  if (!m) return null
  const scale = Number(m[1]), offset = Number(m[2])
  if (!(scale > 0) || !Number.isFinite(offset)) return null
  return {
    shift: -offset / scale,
    speed: Math.abs(scale - 1) > 1e-6 ? (m[5]?.trim() || 'another frame rate') : null,
    via: m[3] as SubtitleSync['via'],
    parts: Number(m[4]) || 1
  }
}

/** Where main's timing of a third-party track stands: lined up, still listening, or nothing matched. */
export function syncState(text: string): SubtitleSync | 'pending' | 'unsure' | null {
  return subtitleSync(text) ?? (/^NOTE vela-sync-pending(?: .*)?$/m.test(text) ? 'pending' : /^NOTE vela-sync-unsure$/m.test(text) ? 'unsure' : null)
}

/** While main is still listening: about how many seconds until the track is synced, and whether that needs playback
 *  to get further (so a paused player can't say). Null when main gave no estimate. */
export function syncEta(text: string): { seconds: number; waits: boolean } | null {
  const m = /^NOTE vela-sync-pending eta=(\d+)( wait)?$/m.exec(text)
  return m ? { seconds: Number(m[1]), waits: !!m[2] } : null
}

/** Text for every cue active at `t` (overlapping signs + dialogue render together). */
export function captionAt(cues: Cue[], t: number): string | null {
  let lo = 0, hi = cues.length - 1, found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cues[mid].start <= t) { found = mid; lo = mid + 1 } else hi = mid - 1
  }
  const lines: string[] = []
  for (let i = found; i >= 0 && i >= found - 4; i--) {
    if (cues[i].start <= t && cues[i].end > t) lines.unshift(cues[i].text)
  }
  return lines.length ? lines.join('\n') : null
}
