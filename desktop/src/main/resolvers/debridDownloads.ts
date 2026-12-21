// Downloads to Real-Debrid: adding torrents by info hash, choosing which of their files to fetch, listing the
// account's torrents with their progress, and deleting them. The token stays in main (see torrentio.ts); the
// renderer only sees hashes, names and progress. Mirrors the iOS app (Services/Downloads/Downloads.swift).
import type { DebridTorrent, DownloadStartItem } from '@shared/types'
import { DESKTOP_UA } from '../http'
import { deviceHeader } from '../device'
import { debridConnection, type Connection } from './torrentio'

const VIDEO = /\.(mkv|mp4|m4v|avi|webm|mov|ts|wmv)$/i
const FAILED = new Set(['error', 'virus', 'dead', 'magnet_error'])

/** Real-Debrid won't download this torrent (HTTP 451, "infringing_file"). */
class BlockedError extends Error {
  constructor() { super('Real-Debrid blocks this file, so it can’t be downloaded. Pick another one.') }
}

function connected(): Connection {
  const conn = debridConnection()
  if (!conn) throw new Error('Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download.')
  return conn
}

/** `form`: sent as application/x-www-form-urlencoded (Real-Debrid's POST bodies). */
async function rd(path: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<unknown> {
  const conn = connected()
  const res = await fetch(conn.rdApi + path, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${conn.secret}`, 'User-Agent': DESKTOP_UA, ...(conn.tunnel ? { 'X-Vela-Device': deviceHeader() } : {}),
      ...(init.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    body: init.form ? new URLSearchParams(init.form).toString() : undefined,
    signal: AbortSignal.timeout(20_000)
  }).catch(() => { throw new Error(conn.tunnel ? `Couldn’t reach the tunnel at ${conn.origin}. Is the laptop on?` : 'Couldn’t reach Real-Debrid.') })
  const text = await res.text()
  let json: unknown = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  // The tunnel's own refusals (wrong password, downloads not allowed, no key saved) say why. Real-Debrid's pass through as they are.
  const tunnelError = conn.tunnel ? (json as { error?: { message?: unknown } } | null)?.error : undefined
  if (tunnelError && typeof tunnelError === 'object' && typeof tunnelError.message === 'string') throw new Error(tunnelError.message)
  if (res.status === 401) throw new Error('Real-Debrid rejected this token.')
  if (res.status === 403) throw new Error('Real-Debrid refused this request. Check that your account has premium time.')
  // Real-Debrid's filename filter ("infringing_file"): it won't fetch this torrent at all.
  if (res.status === 451) throw new BlockedError()
  if (!res.ok) {
    // Real-Debrid explains itself in `error` ("too_many_active_downloads", "infringing_file", …).
    const reason = (json as { error?: unknown } | null)?.error
    throw new Error(typeof reason === 'string' ? `Real-Debrid: ${reason.replaceAll('_', ' ')} (HTTP ${res.status}).` : `Real-Debrid returned HTTP ${res.status}.`)
  }
  return json
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** The account's newest torrents (Real-Debrid returns at most 100 a page). */
export async function debridTorrents(): Promise<DebridTorrent[]> {
  const list = await rd('torrents?limit=100')
  if (!Array.isArray(list)) return []
  return list.flatMap((row: Record<string, unknown>) => typeof row?.id !== 'string' ? [] : [{
    id: row.id,
    filename: typeof row.filename === 'string' ? row.filename : '',
    hash: typeof row.hash === 'string' ? row.hash.toLowerCase() : '',
    bytes: num(row.bytes) ?? 0,
    progress: num(row.progress) ?? 0,
    status: typeof row.status === 'string' ? row.status : '',
    ...(num(row.speed) !== undefined ? { speed: num(row.speed) } : {}),
    ...(num(row.seeders) !== undefined ? { seeders: num(row.seeders) } : {}),
    ...(typeof row.added === 'string' ? { added: row.added } : {})
  }])
}

interface RdFile { id: number; path: string; bytes: number }

/** The wanted files by name; else every video file (no samples); else everything. */
function pick(files: RdFile[], wanted: string[]): string {
  const names = new Set(wanted.map(w => w.toLowerCase()))
  const named = files.filter(f => names.has((f.path.split('/').pop() ?? '').toLowerCase()))
  if (named.length) return named.map(f => f.id).join(',')
  const videos = files.filter(f => VIDEO.test(f.path) && f.bytes >= 30_000_000 && !/sample/i.test(f.path))
  if (videos.length) return videos.map(f => f.id).join(',')
  return 'all'
}

/** Waits (up to 30 s) for Real-Debrid to read the torrent, then starts the wanted files. */
async function chooseFiles(id: string, wanted: string[]): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const info = (await rd(`torrents/info/${encodeURIComponent(id)}`)) as { status?: string; files?: unknown[] } | null
    const status = info?.status ?? ''
    const files: RdFile[] = (info?.files ?? []).flatMap((f: any) => (typeof f?.id === 'number'
      ? [{ id: f.id, path: typeof f.path === 'string' ? f.path : '', bytes: num(f.bytes) ?? 0 }] : []))
    if (status === 'waiting_files_selection' && files.length) {
      await rd(`torrents/selectFiles/${encodeURIComponent(id)}`, { method: 'POST', form: { files: pick(files, wanted) } })
      return
    }
    // Files already chosen (Real-Debrid did it, or it's cached): nothing to do.
    if (['queued', 'downloading', 'downloaded', 'compressing', 'uploading'].includes(status)) return
    if (FAILED.has(status)) throw new Error(`Real-Debrid couldn’t read this torrent (${status}).`)
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error('Real-Debrid is still reading this torrent. Check Downloads in a minute.')
}

/**
 * Adds each torrent (or reuses it when it's already in the account) and starts its files. A torrent Real-Debrid
 * blocks is skipped (listed in `blocked`) and the rest carry on; any other failure stops there (`error`).
 * `started` lists the hashes that did start, so they can be remembered.
 */
export async function debridStartDownloads(raw: unknown): Promise<{ started: string[]; blocked: string[]; error?: string }> {
  if (!Array.isArray(raw) || !raw.length || raw.length > 100) throw new Error('Nothing to download.')
  const items: DownloadStartItem[] = raw.map((x: any) => {
    if (typeof x?.hash !== 'string' || !/^[a-f0-9]{40}$/i.test(x.hash)) throw new Error('Bad torrent.')
    const filenames = Array.isArray(x.filenames) ? x.filenames.filter((f: unknown): f is string => typeof f === 'string' && f.length <= 1000).slice(0, 500) : []
    return { hash: x.hash.toLowerCase(), filenames }
  })
  const existing = await debridTorrents().catch(() => [] as DebridTorrent[])
  const started: string[] = []
  const blocked: string[] = []
  for (const item of items) {
    try {
      const there = existing.find(t => t.hash === item.hash && !FAILED.has(t.status))
      if (there) {
        // Played before or asked for twice: only a torrent still waiting needs its files.
        if (there.status === 'waiting_files_selection') await chooseFiles(there.id, item.filenames)
      } else {
        const added = (await rd('torrents/addMagnet', { method: 'POST', form: { magnet: `magnet:?xt=urn:btih:${item.hash}` } })) as { id?: unknown } | null
        if (typeof added?.id !== 'string') throw new Error('Real-Debrid didn’t accept this torrent.')
        await chooseFiles(added.id, item.filenames)
      }
      started.push(item.hash)
    } catch (err) {
      if (err instanceof BlockedError) { blocked.push(item.hash); continue }
      return { started, blocked, error: (err as Error).message }
    }
  }
  return { started, blocked }
}

export async function debridDeleteTorrent(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9]{1,40}$/.test(id)) throw new Error('Bad torrent.')
  await rd(`torrents/delete/${id}`, { method: 'DELETE' })
}
