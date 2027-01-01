// fetchText, checkServer and tvmaze for Android: the desktop's own code (desktop/src/main/http.ts, tvmaze.ts and the
// `fetch-text` / `check-server` handlers in main/index.ts), running over nativeFetch through build/nodeShims.ts.
import { DESKTOP_UA, getResponse, getText } from '../../desktop/src/main/http'
import { tvmazeEpisodes } from '../../desktop/src/main/tvmaze'
import type { AndroidHost } from './index'

export function createBasics(): Pick<AndroidHost, 'fetchText' | 'checkServer' | 'tvmaze'> {
  return {
    // main/index.ts: ipcMain.handle('fetch-text', …)
    fetchText: (url, headers) => getText(url, { 'User-Agent': DESKTOP_UA, ...headers }),
    // main/index.ts: ipcMain.handle('check-server', …)
    checkServer: async (url) => {
      try { const r = await getResponse(url, { 'User-Agent': DESKTOP_UA }, 8000); r.body?.cancel().catch(() => {}); return true } catch { return false }
    },
    // main/index.ts: ipcMain.handle('tvmaze:episodes', …)
    tvmaze: { episodes: (imdbId) => tvmazeEpisodes(imdbId) },
  }
}
