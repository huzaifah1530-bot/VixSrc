// Resume cache wiring for the app: the IPC the player uses, and saving on quit.
//
// A session id belongs to an HLS stream (played through the cache server, see service.ts) or to a file (read through
// it by byte range, see fileCache.ts / files.ts). The player doesn't care which: it reports where it is against the id.
import { app, ipcMain } from 'electron'
import { beginServerFile, forget, instantFile, noteFile } from './files'
import { existingService, resumeService, resumeStore } from './instance'

const str = (v: unknown, max = 4000): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
const headersOf = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {}
  if (v && typeof v === 'object') for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string' && k.length < 100) out[k] = val
  return out
}

export function registerResumeCache() {
  // Old entries go at start-up (three days unused, folders nothing owns, over the size limit).
  setTimeout(() => { try { resumeStore().purge() } catch { /* a cache that can't be tidied is left as it is */ } }, 5000)
  // Quitting: every session keeps what it has, where the viewer last was.
  app.on('before-quit', () => { try { existingService()?.close() } catch { /* quitting */ } })

  ipcMain.handle('resume:begin', (_e, key: unknown, url: unknown, headers: unknown, position: unknown, source: unknown) => {
    const k = str(key, 200), u = str(url)
    return k && u ? resumeService().begin(k, u, headersOf(headers), num(position), str(source, 300) ?? undefined) : null
  })
  ipcMain.handle('resume:begin-file', async (_e, key: unknown, url: unknown, headers: unknown, position: unknown, format: unknown) => {
    const k = str(key, 200), u = str(url)
    if (!k || !u || !/^https?:/.test(u)) return null
    return beginServerFile(k, u, headersOf(headers), num(position), str(format, 10))
  })
  // The saved copy of an episode, whichever kind it is: an HLS stream's segments or a file's bytes.
  ipcMain.handle('resume:instant', async (_e, key: unknown, position: unknown) => {
    const k = str(key, 200)
    if (!k) return null
    const p = num(position)
    try {
      const hls = await resumeService().instant(k, p)
      if (hls) return { ...hls, format: 'hls', release: '', savedUntil: resumeService().status(hls.id)?.savedUntil ?? 0 }
      return await instantFile(k, p)
    } catch {
      return null
    }
  })
  ipcMain.handle('resume:status', (_e, id: unknown) => {
    const i = str(id, 100)
    return i ? existingService()?.status(i) ?? null : null
  })
  ipcMain.on('resume:attach', (_e, id: unknown, url: unknown, headers: unknown, source: unknown) => {
    const i = str(id, 100), u = str(url)
    if (i && u) existingService()?.attach(i, u, headersOf(headers), false, str(source, 300) ?? undefined)
  })
  ipcMain.on('resume:note', (_e, id: unknown, position: unknown, bufferedTo: unknown) => {
    const i = str(id, 100)
    if (!i) return
    const t = num(position)
    const e = optNum(bufferedTo) ?? t
    if (!noteFile(i, t, e, null)) existingService()?.note(i, t, e)
  })
  ipcMain.on('resume:finish', (_e, id: unknown, position: unknown, duration: unknown) => {
    const i = str(id, 100)
    if (!i) return
    existingService()?.finish(i, num(position), num(duration))
    forget(i)
  })
  ipcMain.on('resume:discard', (_e, id: unknown) => {
    const i = str(id, 100)
    if (!i) return
    existingService()?.discard(i)
    forget(i)
  })
  ipcMain.on('resume:describe', (_e, key: unknown, title: unknown, art: unknown) => {
    const k = str(key, 200), t = str(title, 400)
    if (k && t) resumeStore().describe(k, { title: t, art: str(art, 1000) ?? '' })
  })
  ipcMain.handle('resume:list', () => resumeStore().list())
  // Deleting: whatever is playing it stops saving first, so it doesn't come back when the player closes.
  ipcMain.handle('resume:delete', (_e, key: unknown) => {
    const k = str(key, 200)
    if (k) { existingService()?.forget(x => x === k); resumeStore().delete(k) }
    return resumeStore().list()
  })
  ipcMain.on('resume:remove', (_e, key: unknown) => {
    const k = str(key, 200)
    if (k) { existingService()?.forget(x => x === k); resumeStore().delete(k) }
  })
  ipcMain.on('resume:remove-prefix', (_e, prefix: unknown) => {
    const p = str(prefix, 200)
    if (p) { existingService()?.forget(x => x.startsWith(p)); resumeStore().removePrefix(p) }
  })
  ipcMain.handle('resume:clear', () => {
    existingService()?.forget(() => true)
    resumeStore().removeAll()
    return resumeStore().list()
  })
}
