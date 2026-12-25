// Which Torrentio file to recommend on this computer, right now. It depends on the kind of connection (about 10 Mbps
// on Wi-Fi, 2 on mobile data; see shared/sourceRating.ts) and on whether the screen shows HDR. Nothing is measured.
import type { ResolvedStream } from '@shared/types'
import { recommendedOrder, type Network, type RankInput } from '@shared/sourceRating'
export interface Connection {
  network: Network
  /** The screen shows HDR properly. */
  hdrDisplay: boolean
}
/** Mobile data when the system says so (Chromium rarely does on a desktop), Low Data Mode when the page asks to save data. */
export function currentNetwork(): Network {
  const c = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection
  if (c?.type === 'cellular') return c.saveData ? 'lowdata' : 'cellular'
  if (c?.saveData) return 'lowdata'
  return 'wifi'
}
/** Whether the screen shows HDR properly (an HDR display with HDR switched on). On a normal screen HDR looks washed out. */
export function hdrDisplay(): boolean {
  try { return window.matchMedia('(dynamic-range: high)').matches } catch { return false }
}
export function currentConnection(): Connection {
  return { network: currentNetwork(), hdrDisplay: hdrDisplay() }
}
/** Audio Chromium can't decode: FFmpeg converts it, which starts a little slower. */
const CONVERTED_AUDIO = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos)\b/i
export function rankInput(s: ResolvedStream): RankInput {
  return { name: s.name, mbps: s.mbps ?? null, capped: !!s.capped, preferred: !CONVERTED_AUDIO.test(s.name) }
}
/** Indexes of `sources`, most recommended first; files over a tunnel password's cap are left out. */
export function recommendedIndexes(sources: ResolvedStream[], connection: Connection): number[] {
  return recommendedOrder(sources.map(rankInput), connection)
}
/** The recommended file, or -1 when nothing can be played. */
export function recommendedIndex(sources: ResolvedStream[]): number {
  return recommendedIndexes(sources, currentConnection())[0] ?? -1
}
