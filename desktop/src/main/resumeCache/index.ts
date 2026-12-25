// Resume cache wiring for the app: the IPC the player uses, and saving on quit.
//
// A session id can belong to an HLS stream (played through the cache server, see service.ts) or to a Torrentio file the
// converter made into segments (see media/remux.ts). The player doesn't care which: it reports where it is against
// the id, and main routes it.
import { app, ipcMain } from 'electron'
import { restoreRemuxSession, resumeDiscardRemux, resumeFinishRemux, resumeNoteRemux, saveRemuxOnQuit } from '../media/remux'
import { existingService, resumeService, resumeStore } from './instance'

const str = (v: unknown, max = 4000): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
const headersOf = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {}
  if (v && typeof v === 'object') for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string' && k.length < 100) out[k] = val
  return out
}

export function registerResumeCache() {
  // Old entries go at start-up (three days unused, folders nothing owns, over the size limit).
  setTimeout(() => { try { resumeStore().purge() } catch { /* a cache that can't be tidied is left as it is */ } }, 5000)
  app.on('before-quit', () => {
    try { existingService()?.close() } catch { /* quitting */ }
    try { saveRemuxOnQuit() } catch { /* quitting */ }
  })

  ipcMain.handle('resume:begin', (_e, key: unknown, url: unknown, headers: unknown, position: unknown) => {
    const k = str(key, 200), u = str(url)
    return k && u ? resumeService().begin(k, u, headersOf(headers), num(position)) : null
  })
  ipcMain.handle('resume:instant', (_e, key: unknown, position: unknown) => {
    const k = str(key, 200)
    return k ? resumeService().instant(k, num(position)) : null
  })
  ipcMain.handle('resume:instant-file', (_e, key: unknown, position: unknown) => {
    const k = str(key, 200)
    return k ? restoreRemuxSession(k, num(position)) : null
  })
  ipcMain.on('resume:attach', (_e, id: unknown, url: unknown, headers: unknown) => {
    const i = str(id, 100), u = str(url)
    if (i && u) existingService()?.attach(i, u, headersOf(headers))
  })
  ipcMain.on('resume:note', (_e, id: unknown, position: unknown) => {
    const i = str(id, 100)
    if (!i) return
    existingService()?.note(i, num(position))
    resumeNoteRemux(i, num(position))
  })
  ipcMain.on('resume:finish', (_e, id: unknown, position: unknown, duration: unknown) => {
    const i = str(id, 100)
    if (!i) return
    existingService()?.finish(i, num(position), num(duration))
    resumeFinishRemux(i, num(position), num(duration))
  })
  ipcMain.on('resume:discard', (_e, id: unknown) => {
    const i = str(id, 100)
    if (!i) return
    existingService()?.discard(i)
    resumeDiscardRemux(i)
  })
  ipcMain.on('resume:remove', (_e, key: unknown) => { const k = str(key, 200); if (k) resumeStore().remove(k) })
  ipcMain.on('resume:remove-prefix', (_e, prefix: unknown) => { const p = str(prefix, 200); if (p) resumeStore().removePrefix(p) })
  ipcMain.on('resume:clear', () => resumeStore().removeAll())
}
