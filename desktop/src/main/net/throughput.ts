// A short test download of the file that is playing, to find out what the connection can carry. Done here, not in the
// player: the player's own buffer only grows as fast as the video plays. The speed is worked out by
// shared/throughput.ts (the same on the phone).
import { sustainedMbps, type Sample } from '@shared/throughput'

export interface ProbeOptions {
  /** How much to read at most. */
  bytes?: number
  /** How long to read for at most, once data is coming. */
  readMs?: number
  /** How long to wait for the first byte. */
  firstByteMs?: number
  /** Where in the file to read from: away from the start, which the player has already fetched. */
  offset?: number
  headers?: Record<string, string>
}

/** Reads `bytes` from `offset` on and returns the Mbps the connection kept up, or null when nothing useful arrived. */
export async function measureThroughput(url: string, options: ProbeOptions = {}): Promise<number | null> {
  const { bytes = 8_000_000, readMs = 7000, firstByteMs = 8000, offset = 20_000_000, headers = {} } = options
  const attempt = async (start: number): Promise<number | null | 'beyond'> => {
    const controller = new AbortController()
    const begun = performance.now()
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), firstByteMs)
    try {
      const res = await fetch(url, { headers: { ...headers, Range: `bytes=${start}-${start + bytes - 1}` }, signal: controller.signal })
      // The file is shorter than where the test was meant to start: read from the beginning instead.
      if (res.status === 416) { res.body?.cancel().catch(() => {}); return 'beyond' }
      if (!res.ok || !res.body) { res.body?.cancel().catch(() => {}); return null }
      const reader = res.body.getReader()
      const samples: Sample[] = []
      let total = 0
      let stopAt = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        const now = performance.now()
        if (!samples.length) {
          // Data is coming: the rest of the wait is for the reading itself.
          clearTimeout(timer)
          timer = setTimeout(() => controller.abort(), readMs + 2000)
          stopAt = now + readMs
        }
        samples.push({ ms: now - begun, bytes: total })
        if (total >= bytes || now >= stopAt) { reader.cancel().catch(() => {}); break }
      }
      return sustainedMbps(samples)
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  const first = await attempt(offset)
  if (first === 'beyond') {
    const again = await attempt(0)
    return again === 'beyond' ? null : again
  }
  return first
}
