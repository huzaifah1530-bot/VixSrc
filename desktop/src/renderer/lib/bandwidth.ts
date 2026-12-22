// What this computer's connection has been seen to deliver while a Torrentio file played, kept apart for each
// network type and for the tunnel and a direct Real-Debrid link (a tunnel can't be faster than the home upload
// behind it). The source list uses it to pick the recommended file; until something has played, it assumes a
// default for the network type (shared/sourceRating.ts). Stays on this computer.
import { create } from 'zustand'
import type { Network } from '@shared/sourceRating'

export type Route = 'tunnel' | 'direct'
interface Entry { mbps: number; at: number }

const STORAGE_KEY = 'vela_bandwidth'
/** A measurement this old no longer says much about the connection. */
const MAX_AGE_MS = 30 * 24 * 3600_000
/** How much of a new sample goes into the running figure. */
const WEIGHT = 0.3
/** Samples outside this range are noise (a stalled read, a cached chunk). */
const MIN_MBPS = 0.3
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
  record: (network: Network, route: Route, mbps: number) => void
}

export const useBandwidth = create<BandwidthState>((set, get) => ({
  entries: load(),
  measured: (network, route) => {
    const e = get().entries[keyFor(network, route)]
    return e && Date.now() - e.at < MAX_AGE_MS ? e.mbps : null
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

/**
 * Watches one playback and records how fast the file arrives. Every few seconds it compares how far the buffer
 * grew with the file's average bitrate. Only seconds when the player is actually downloading count: with a
 * well-filled buffer the browser stops reading, and that says nothing about the connection.
 */
export class BandwidthMeter {
  private lastEnd = -1
  private lastAt = 0

  constructor(private fileMbps: number, private network: Network, private route: Route) {}

  /** Call from the video's `progress` event. */
  sample(video: HTMLVideoElement) {
    const now = performance.now()
    let end = -1
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.5 && video.buffered.end(i) >= video.currentTime) end = video.buffered.end(i)
    }
    const ahead = end - video.currentTime
    // No data at the playhead, or a full buffer: nothing to learn.
    if (end < 0 || ahead > 25) { this.lastEnd = -1; return }
    // First look, or the playhead jumped: start again from here.
    if (this.lastEnd < 0 || end < this.lastEnd - 0.5) { this.lastEnd = end; this.lastAt = now; return }
    const seconds = (now - this.lastAt) / 1000
    const gained = end - this.lastEnd
    if (seconds < 4) return
    this.lastEnd = end
    this.lastAt = now
    // Nothing arrived: the server may have been busy making the next piece, which says little about the connection.
    if (gained <= 0) return
    useBandwidth.getState().record(this.network, this.route, (gained * this.fileMbps) / seconds)
  }
}
