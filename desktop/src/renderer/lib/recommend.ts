// Which Torrentio file to recommend on this computer, right now. The choice depends on the connection (see
// shared/sourceRating.ts) and on what earlier playbacks measured (lib/bandwidth.ts).
import type { ResolvedStream } from '@shared/types'
import { recommendedOrder, usableMbps, type Network, type RankInput } from '@shared/sourceRating'
import { useDebridLink } from '@/stores/debridLink'
import { currentNetwork, useBandwidth, type Route } from './bandwidth'

export interface Connection {
  network: Network
  route: Route
  /** What playback has measured on this network and route, or null. */
  measured: number | null
  /** Mbps of file bitrate (peak included) this connection can carry. */
  usable: number
}

export function currentConnection(): Connection {
  const network = currentNetwork()
  const route: Route = useDebridLink.getState().via === 'tunnel' ? 'tunnel' : 'direct'
  const measured = useBandwidth.getState().measured(network, route)
  return { network, route, measured, usable: usableMbps(network, measured) }
}

/** Audio Chromium can't decode: FFmpeg converts it, which starts a little slower. */
const CONVERTED_AUDIO = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos)\b/i

export function rankInput(s: ResolvedStream): RankInput {
  return { name: s.name, mbps: s.mbps ?? null, capped: !!s.capped, preferred: !CONVERTED_AUDIO.test(s.name) }
}

/** Indexes of `sources`, most recommended first; files over a tunnel password's cap are left out. */
export function recommendedIndexes(sources: ResolvedStream[], usable: number): number[] {
  return recommendedOrder(sources.map(rankInput), usable)
}

/** The recommended file, or -1 when nothing can be played. */
export function recommendedIndex(sources: ResolvedStream[]): number {
  return recommendedIndexes(sources, currentConnection().usable)[0] ?? -1
}
