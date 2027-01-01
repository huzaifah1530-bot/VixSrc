// desktop/src/main/subtitles/sync.ts on Android (build/nodeShims.ts puts this file wherever that one is imported).
//
// Desktop lines third-party subtitles up with a Torrentio file by hearing minutes of its sound through FFmpeg. Android
// has no FFmpeg; the sound reader comes with VelaAudio in Phase 4. Until then every track is what desktop's
// `trackSync` returns when it can't hear the file (no FFmpeg, or no length): the downloaded lines as WebVTT, untimed,
// with no NOTE lines and not marked incomplete, so the player shows them as they are and stops asking. A file with no
// cues the parser can read is handed over untouched, as on desktop.
//
// `parseCues`, the NOTE constants and the types are desktop's own, re-exported (that file's Node parts are only
// reached through FFmpeg, which this file never calls).
import { INCOMPLETE } from '../../../../desktop/src/main/media/cues'
import { parseCues, type PlayView, type SyncSource, type TextCue } from '../../../../desktop/src/main/subtitles/sync'

export { parseCues, SYNC_NOTE, SYNC_PENDING, SYNC_UNSURE } from '../../../../desktop/src/main/subtitles/sync'
export type { PlayView, SyncSource, TextCue } from '../../../../desktop/src/main/subtitles/sync'

/** Desktop's `clock`: seconds as a WebVTT timestamp, always with the hour. */
const clock = (t: number) => {
  const ms = Math.round(Math.max(0, t) * 1000)
  const h = Math.floor(ms / 3_600_000), m = Math.floor(ms / 60_000) % 60, s = Math.floor(ms / 1000) % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

/** Desktop's `retimed` with no timings found: every cue where the subtitle puts it. */
function retimed(cues: TextCue[], notes: string[], final: boolean): string {
  const out = ['WEBVTT', ...notes]
  for (const c of cues) {
    if (c.end <= 0) continue
    out.push(`${clock(c.start)} --> ${clock(c.end)}\n${c.text}`)
  }
  if (!final) out.push(INCOMPLETE)
  return out.join('\n\n') + '\n'
}

/** Nothing is being timed on Android, so there is nothing to stop. */
export function stopSyncExcept(_keep?: string): void {}

/** A third-party track's text for the player, as desktop's `trackSync` gives it when the file can't be heard. */
export function trackSync(_source: SyncSource, _name: string): (raw: string, view: PlayView) => string {
  let cues: TextCue[] | null = null
  let text: string | null = null
  return (raw) => {
    cues ??= parseCues(raw)
    if (!cues.length) return raw
    return (text ??= retimed(cues, [], true))
  }
}
