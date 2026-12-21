// Whether Real-Debrid is linked on this PC, and how: with an API token, or through a Vela Tunnel. Only the screens
// use this. The Torrentio server stays in the settings as it is (its address, its stored name, its place in the
// list); until something is linked it simply isn't shown, and once it is, it's shown as "Real Debrid" or
// "Vela Server". The Settings window says when the link changes, so every window updates at once.
import { create } from 'zustand'
import type { StreamServer } from '@shared/types'
import { isTorrentio } from './settings'

export type DebridVia = 'key' | 'tunnel' | null

interface DebridLinkState {
  via: DebridVia
  /** The tunnel's address, like https://home.duckdns.org:8000, when it's a tunnel. */
  address: string | null
  refresh: () => Promise<void>
}

const CHANGED_KEY = 'vela_debrid_link_changed'

export const useDebridLink = create<DebridLinkState>(set => ({
  via: null,
  address: null,
  refresh: async () => {
    try {
      const status = await window.vela.debrid.status()
      set({ via: status.connected ? (status.via ?? 'key') : null, address: status.connected ? (status.tunnel?.address ?? null) : null })
    } catch { set({ via: null, address: null }) }
  }
}))

/** Tells every window that Real-Debrid or the tunnel was connected or disconnected. */
export function announceDebridChange(): void {
  try { localStorage.setItem(CHANGED_KEY, String(Date.now())) } catch { /* storage unavailable */ }
  void useDebridLink.getState().refresh()
}

if (typeof window !== 'undefined' && window.vela) {
  void useDebridLink.getState().refresh()
  window.addEventListener('storage', e => { if (e.key === CHANGED_KEY) void useDebridLink.getState().refresh() })
  window.addEventListener('focus', () => { void useDebridLink.getState().refresh() })
}

/** The name a server is shown under: the Torrentio server is "Real Debrid", or "Vela Server" through a tunnel. */
export function serverLabel(server: StreamServer | undefined | null, via: DebridVia): string {
  if (!server) return ''
  if (!isTorrentio(server)) return server.name
  return via === 'tunnel' ? 'Vela Server' : 'Real Debrid'
}

/** The address a server is shown with: the Torrentio server shows the tunnel's address, or Real-Debrid's. */
export function serverAddress(server: StreamServer, via: DebridVia, address: string | null): string {
  if (!isTorrentio(server)) return server.base
  return via === 'tunnel' ? (address ?? 'Vela Tunnel') : 'https://real-debrid.com'
}

/** Positions (in the stored list) of the servers that are shown: the Torrentio server only once something is linked. */
export function shownServerIndices(servers: StreamServer[], via: DebridVia): number[] {
  return servers.flatMap((s, i) => (!isTorrentio(s) || via !== null ? [i] : []))
}
