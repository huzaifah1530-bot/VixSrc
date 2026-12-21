// Vela Tunnel: a laptop at home that Real-Debrid traffic goes through (see PLAN-vela-tunnel.md). A password on
// the tunnel can be capped to some megabits a second of streaming. The rules below are the same on iOS.

/** A file counts as unavailable above this share of the cap: bitrates are averages and scenes go above them. */
export const CAP_HEADROOM = 0.85

/** The tunnel listens on this port only, so it's what an address without a port means. */
export const TUNNEL_PORT = 8000

const mbpsText = (mbps: number) => (Number.isInteger(mbps) ? String(mbps) : mbps.toFixed(1))

/** Whether a file's average bitrate is too high for the password's cap. A file of unknown bitrate is allowed. */
export const exceedsCap = (mbps: number | undefined, cap: number | null | undefined): boolean =>
  typeof cap === 'number' && cap > 0 && typeof mbps === 'number' && mbps > cap * CAP_HEADROOM

/** What the viewer is told about a capped password. */
export const capMessage = (cap: number): string =>
  `Your password is restricted to ${mbpsText(cap)} Mbps of streaming. Files that need more than about ${mbpsText(Math.floor(cap * CAP_HEADROOM * 10) / 10)} Mbps are unavailable.`

/**
 * What someone typed as the tunnel's address (`name.duckdns.org`, `1.2.3.4:8000`, `http://name.duckdns.org`) as an
 * origin like `http://name.duckdns.org:8000`. Null when it isn't an address.
 */
export function tunnelOrigin(raw: string): string | null {
  const text = raw.trim()
  if (!text || text.length > 300) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname || url.username || url.password) return null
    return `${url.protocol}//${url.hostname.includes(':') ? `[${url.hostname.replace(/^\[|\]$/g, '')}]` : url.hostname}:${url.port || TUNNEL_PORT}`
  } catch { return null }
}
