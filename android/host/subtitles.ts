// Third-party subtitles and the SubDL key for Android: the `subtitles` and `subdl` parts of window.vela. The desktop's
// own code (desktop/src/main/subtitles/thirdParty.ts and subdl.ts), as main/index.ts wires it:
//   ipcMain.handle('subtitles:third-party', (_e, query) => thirdPartyFor(query).catch(() => []))
//   ipcMain.handle('subdl:status' | 'subdl:set-key' | 'subdl:clear', …)
// Its requests go out through nativeFetch (build/nodeShims.ts). SubDL tracks are served from the local media server
// (host/replace/media/remux.ts). The key is written with safeStorage to userData/subdl.bin; on Android that file lives
// in VelaSecure, encrypted with the Android Keystore (host/shims/electron.ts and fs.ts), and never reaches the page's
// own code.
import { clearSubdlKey, setSubdlKey, subdlStatus } from '../../desktop/src/main/subtitles/subdl'
import { thirdPartyFor } from '../../desktop/src/main/subtitles/thirdParty'
import { flushFs } from './shims/fs'
import type { AndroidHost } from './index'

export function createSubtitles(): Pick<AndroidHost, 'subtitles' | 'subdl'> {
  return {
    subtitles: {
      thirdParty: (query) => thirdPartyFor(query).catch(() => []),
    },
    subdl: {
      status: () => subdlStatus(),
      // Desktop writes the key synchronously; here the write reaches VelaSecure in the background, so wait for it
      // before saying it is saved.
      setKey: async (key) => {
        const status = await setSubdlKey(key)
        await flushFs()
        return status
      },
      clear: async () => {
        clearSubdlKey()
        await flushFs()
      },
    },
  }
}
