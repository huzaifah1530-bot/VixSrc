// Torrentio, Real-Debrid and Vela Tunnel: the `debrid` and `torrentio` parts of window.vela.
//
// These are desktop/src/main/resolvers/torrentio.ts and tunnel.ts, unchanged, mapped the way desktop/src/main/index.ts
// registers them and desktop/src/preload/index.ts calls them. What they need from Node and Electron comes from the
// shims (build/nodeShims.ts): `fetch` is nativeFetch (any header, manual redirects), and the Real-Debrid key and
// tunnel password are written with safeStorage + fs into VelaSecure. The modules they import that can't run here are
// replaced (host/replace/): the byte cache is VelaMedia's FileCache.kt, there is no FFmpeg (files play as they are),
// and Quick Resume for these files waits for Phase 5.
import {
  clearDebridToken, debridStatus, setDebridToken, setTunnelConnection, torrentioRelease, torrentioResolve, torrentioStreams,
} from '../../desktop/src/main/resolvers/torrentio'
import type { AndroidHost } from './index'

export function createTorrentio(): Pick<AndroidHost, 'debrid' | 'torrentio'> {
  return {
    debrid: {
      status: () => debridStatus(),
      setToken: token => setDebridToken(token),
      // ipcRenderer.invoke: a throw becomes a rejection, and the answer is a promise either way.
      clear: async () => clearDebridToken(),
      setTunnel: (address, password) => setTunnelConnection(address, password),
    },
    torrentio: {
      streams: (imdbId, season, episode) => torrentioStreams(imdbId, season, episode),
      resolve: (id, resumeKey) => torrentioResolve(id, resumeKey),
      // ipcRenderer.send: nothing comes back to the page, a failure included.
      release: keepFiles => {
        try { torrentioRelease(keepFiles === true) } catch (e) { console.error('[vela] torrentio.release failed', e) }
      },
    },
  }
}
