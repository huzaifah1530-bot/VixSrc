// The resume cache's slow-connection warning. A saved copy started at once; halfway through it, the question is
// whether the real stream, now downloading in the background, will keep up once the saved part runs out.
// The iOS app has the same rules (ResumeWarning.swift).
import type { ResumeStatus } from './types'

/**
 * The warning to show when the viewer is at `t`, null for none, or undefined while it can't be said yet.
 *  - Before the halfway point: not yet.
 *  - The stream hasn't been found, or hasn't sent enough to measure: wait until three quarters, then warn.
 *  - It downloads less than 1.1 seconds of video per second: warn (below 1 it can only fall behind).
 */
export function slowWarning(s: ResumeStatus, t: number): string | null | undefined {
  const span = s.savedUntil - s.savedFrom
  if (s.failed || s.complete || span <= 2) return null
  if (t < s.savedFrom + span / 2) return undefined
  const late = t >= s.savedFrom + span * 0.75
  if (!s.attached) return late ? 'Still connecting. Playback may pause when the saved part runs out.' : undefined
  if (s.rate === null) return late ? 'Your connection is slow to get going. Playback may pause soon.' : undefined
  return s.rate < 1.1 ? 'Your connection is slower than this video. Playback may pause soon.' : null
}