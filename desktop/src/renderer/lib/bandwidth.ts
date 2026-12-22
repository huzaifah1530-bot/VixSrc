// What this computer's connection to Real-Debrid (or to the Vela Tunnel) has been measured to carry, kept apart for
// each network type and for the tunnel and a direct link (a tunnel can't be faster than the home upload behind it).
// The source list uses it to pick the recommended file; until something has been measured it assumes a typical
// figure for the network type (shared/sourceRating.ts). Stays on this computer.
//
// It is measured with a short test download of the file that is playing (main/net/throughput.ts), not read off the
// player: while a video plays the player only tops up what was watched, so its buffer grows at the video's own bitrate
// whatever the connection could do.
import { create } from 'zustand'
import type { Network, Route } from '@shared/sourceRating'

export type { Route } from '@shared/sourceRating'
interface Entry { mbps: number; at: number }

const STORAGE_KEY = 'vela_bandwidth_v2'
/** A measurement this old no longer says much about the connection. */
const MAX_AGE_MS = 30 * 24 * 3600_000
/** How long a measurement is trusted before the next test download. */
export const REMEASURE_AFTER_MS = 10 * 60_000
/** How much of a new measurement goes into the running figure: a connection changes, so recent counts for a lot. */
const WEIGHT = 0.5
/** Figures outside this range are noise. */
const MIN_MBPS = 0.1
const MAX_MBPS = 2000

const keyFor = (network: Network, route: Route) => `${network}|${route}`

function load(): Record<string, Entry> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, Entry>
    return raw && typeof raw === 'object' ? raw : {}
  } catch { return {} }
}

interface BandwidthState {
  entries: Record<string, Entry>
  /** The running figure for this network and route, or null when there is none (or it's old). */
  measured: (network: Network, route: Route) => number | null
  /** How long ago it was measured, or Infinity. */
  ageMs: (network: Network, route: Route) => number
  record: (network: Network, route: Route, mbps: number) => void
}

export const useBandwidth = create<BandwidthState>((set, get) => ({
  entries: load(),
  measured: (network, route) => {
    const e = get().entries[keyFor(network, route)]
    return e && Date.now() - e.at < MAX_AGE_MS ? e.mbps : null
  },
  ageMs: (network, route) => {
    const e = get().entries[keyFor(network, route)]
    return e ? Date.now() - e.at : Infinity
  },
  record: (network, route, mbps) => {
    if (!Number.isFinite(mbps) || mbps < MIN_MBPS || mbps > MAX_MBPS) return
    const key = keyFor(network, route)
    const old = get().entries[key]
    const fresh = old && Date.now() - old.at < MAX_AGE_MS
    const next = { mbps: fresh ? old.mbps * (1 - WEIGHT) + mbps * WEIGHT : mbps, at: Date.now() }
    const entries = { ...get().entries, [key]: next }
    set({ entries })
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(entries)) } catch { /* storage unavailable */ }
  }
}))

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

let measuring = false
/**
 * Measures the connection with a short test download of the file that is playing, unless it was measured lately for
 * this network and route. Does nothing if a measurement is already running.
 */
export async function measureIfStale(sourceId: string, route: Route): Promise<void> {
  const network = currentNetwork()
  if (measuring || useBandwidth.getState().ageMs(network, route) < REMEASURE_AFTER_MS) return
  measuring = true
  try {
    const mbps = await window.vela.torrentio.probe(sourceId)
    if (mbps) useBandwidth.getState().record(network, route, mbps)
  } catch { /* nothing measured this time */ } finally { measuring = false }
}
