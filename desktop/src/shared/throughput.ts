// How fast a connection is, from a short test download. Mirrored in the iOS app (inside Services/SourceRating.swift);
// ios/ParityTests checks both give the same answers (scripts/parity-vectors.ts).
//
// The player's own buffer can't say: while a video plays, the player only tops up what was watched, so how fast the
// buffer grows is the file's own bitrate, whatever the connection could do. A test download of the file that is
// playing (a few megabytes from the middle of it) shows what the connection can carry.

/** Bytes received so far, `ms` after the request was made. One entry for each piece of data that arrived. */
export interface Sample { ms: number; bytes: number }

/** Time given to the connection to get up to speed, which is left out of the figure. */
export const RAMP_MS = 500
/** A download that finished faster than this is counted as if it had taken this long (it was at least that fast). */
export const MIN_SPAN_MS = 200
export const MAX_MBPS = 2000

/**
 * The speed the connection kept up, in Mbps, or null when too little arrived to say. The first piece (and the first
 * half second after it) is left out, since it only shows how long the server took to answer and the ramp-up. A file
 * that came in under a second counts from its first piece.
 */
export function sustainedMbps(samples: Sample[]): number | null {
  if (samples.length < 2) return null
  const first = samples[0]
  const last = samples[samples.length - 1]
  let from = first
  if (last.ms - first.ms >= 3 * RAMP_MS) from = samples.find(s => s.ms >= first.ms + RAMP_MS) ?? first
  const bytes = last.bytes - from.bytes
  if (bytes <= 0) return null
  const ms = Math.max(last.ms - from.ms, MIN_SPAN_MS)
  return Math.min(MAX_MBPS, (bytes * 8) / 1e6 / (ms / 1000))
}
