// Which Torrentio file to recommend on this computer, right now. The choice depends on the connection (see
// shared/sourceRating.ts), on what a test download measured (lib/bandwidth.ts) and on whether the screen shows HDR.
import type { ResolvedStream } from '@shared/types'
import { budgetMbps, recommendedOrder, usableMbps, type Network, type RankInput, type Route } from '@shared/sourceRating'
import { useDebridLink } from '@/stores/debridLink'
import { currentNetwork, hdrDisplay, useBandwidth } from './bandwidth'

export interface Connection {
  network: Network
  route: Route
  /** What a test download measured on this network and route, or null. */
  measured: number | null
  /** Mbps of file bitrate (busy scenes included) this connection can carry. */
  usable: number
  /** The biggest average bitrate that is recommended (also limited where data costs something). */
  budget: number
  /** The screen shows HDR properly. */
  hdrDisplay: boolean
}

export function currentConnection(): Connection {
  const network = currentNetwork()
  const route: Route = useDebridLink.getState().via === 'tunnel' ? 'tunnel' : 'direct'
  const measured = useBandwidth.getState().measured(network, route)
  const usable = usableMbps(network, measured, route)
  return { network, route, measured, usable, budget: budgetMbps(network, usable), hdrDisplay: hdrDisplay() }
}

/** Audio Chromium can't decode: FFmpeg converts it, which starts a little slower. */
const CONVERTED_AUDIO = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos)\b/i

export function rankInput(s: ResolvedStream): RankInput {
  return { name: s.name, mbps: s.mbps ?? null, capped: !!s.capped, preferred: !CONVERTED_AUDIO.test(s.name) }
}

/** Indexes of `sources`, most recommended first; files over a tunnel password's cap are left out. */
export function recommendedIndexes(sources: ResolvedStream[], connection: Connection): number[] {
  return recommendedOrder(sources.map(rankInput), connection.usable, { network: connection.network, hdrDisplay: connection.hdrDisplay })
}

/** The recommended file, or -1 when nothing can be played. */
export function recommendedIndex(sources: ResolvedStream[]): number {
  return recommendedIndexes(sources, currentConnection())[0] ?? -1
}
