// Downloads on this computer, as main reports them (main/offline/downloads.ts). The list is fetched once and again
// whenever main says something changed, so every page shows the same progress.
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { MediaItem, MediaType, OfflineDownload, OfflineTitle } from '@shared/types'
import { minutesText } from '@/lib/format'

interface OfflineStore {
  list: OfflineDownload[]
  loaded: boolean
  refresh: () => Promise<void>
}

let pending: Promise<void> | null = null
let again = false

export const useOffline = create<OfflineStore>(set => ({
  list: [],
  loaded: false,
  // One request at a time; a change that comes in meanwhile asks once more when it's done.
  refresh: () => {
    if (pending) { again = true; return pending }
    pending = (async () => {
      do {
        again = false
        try { set({ list: await window.vela.offline.list(), loaded: true }) } catch { /* the next change tries again */ }
      } while (again)
      pending = null
    })()
    return pending
  }
}))

if (typeof window !== 'undefined' && window.vela?.offline) {
  void useOffline.getState().refresh()
  window.vela.on('offline-changed', () => { void useOffline.getState().refresh() })
}

/** `movie:603` or `tv:1399`: one title, whatever number of its episodes is downloaded. */
export const titleKeyOf = (t: { type: MediaType; tmdbId: string }) => `${t.type}:${t.tmdbId}`

/** A title's downloads (a movie's one, or a show's episodes in order). */
export function downloadsOf(list: OfflineDownload[], key: string): OfflineDownload[] {
  return list.filter(d => titleKeyOf(d.title) === key)
    .sort((a, b) => (a.episode?.season ?? 0) - (b.episode?.season ?? 0) || (a.episode?.episode ?? 0) - (b.episode?.episode ?? 0))
}

export const useTitleDownloads = (key: string) => {
  const list = useOffline(s => s.list)
  return downloadsOf(list, key)
}

/** One entry per title, newest download first. */
export function titlesOf(list: OfflineDownload[]): { key: string; title: OfflineTitle; items: OfflineDownload[] }[] {
  const out = new Map<string, { key: string; title: OfflineTitle; items: OfflineDownload[] }>()
  for (const d of list) {
    const key = titleKeyOf(d.title)
    const entry = out.get(key) ?? { key, title: d.title, items: [] }
    entry.items.push(d)
    out.set(key, entry)
  }
  return [...out.values()].map(e => ({ ...e, items: downloadsOf(e.items, e.key) }))
}

/** What the rest of the app knows a title as. */
export const mediaItemOf = (t: OfflineTitle): MediaItem => ({
  tmdbId: t.tmdbId, type: t.type, title: t.title, description: t.description, posterPath: t.posterPath ?? null,
  backdropPath: t.backdropPath ?? null, rating: t.rating ?? null, year: t.year, popularity: 0
})

/** The finished download of a movie or episode, if there is one. */
export function finishedDownload(list: OfflineDownload[], item: { type: MediaType; tmdbId: string }, season?: number | null, episode?: number | null) {
  return list.find(d => d.state === 'done' && titleKeyOf(d.title) === titleKeyOf(item) &&
    (item.type === 'movie' || (d.episode?.season === season && d.episode?.episode === episode)))
}

export const isActive = (d: OfflineDownload) => d.state === 'downloading' || d.state === 'queued' || d.state === 'waiting'
export const fractionOf = (d: OfflineDownload) => (d.state === 'done' ? 1 : d.total > 0 ? Math.min(1, d.bytes / d.total) : 0)

/** Sizes as Windows shows them (1 GB = 1024³ bytes), one decimal at most: "4.2 GB", "12 GB", "850 MB". */
export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) return '0 MB'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb < 10 ? gb.toFixed(1).replace(/\.0$/, '') : Math.round(gb)} GB`
  const mb = bytes / 1024 ** 2
  return `${mb < 10 ? mb.toFixed(1).replace(/\.0$/, '') : Math.round(mb)} MB`
}

/** "24.6 MB/s". */
export const formatSpeed = (bytesPerSec: number) => `${formatBytes(bytesPerSec)}/s`

/** Time left, as the rest of the app writes it: "1h 20m", "12m", "Under a minute" (null when unknown). */
export function formatEta(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null
  if (seconds < 60) return 'Under a minute'
  return minutesText(seconds / 60)
}

/** The state's name (DESIGN.md, terminology): Waiting, Downloading, Paused, Downloaded, Couldn’t download. */
export function stateName(d: OfflineDownload): string {
  switch (d.state) {
    case 'queued': case 'waiting': return 'Waiting'
    case 'paused': return 'Paused'
    case 'failed': return 'Couldn’t download'
    case 'done': return 'Downloaded'
    case 'downloading': return 'Downloading'
  }
}

/** One short line for a download that isn't finished: where it's at. */
export function stateLine(d: OfflineDownload): string {
  const pct = `${Math.round(fractionOf(d) * 100)}%`
  switch (d.state) {
    case 'queued': return d.bytes > 0 ? `Waiting · ${pct}` : 'Waiting'
    case 'paused': return `Paused · ${pct}`
    case 'waiting': return downloadProblem(d).title
    case 'failed': return downloadProblem(d).title
    case 'done': return 'Downloaded'
    case 'downloading': {
      const eta = formatEta(d.eta)
      return d.total > 0 && eta ? (eta === 'Under a minute' ? 'Under a minute left' : `${eta} left`) : 'Starting…'
    }
  }
}

/**
 * What went wrong with a download, in the viewer's words: a title, one sentence of what to do, and the raw text for
 * the error report. The download keeps the message it stopped with; the services involved are named only where the
 * viewer has to deal with them (connecting Real-Debrid or Vela Tunnel).
 */
export function downloadProblem(d: Pick<OfflineDownload, 'state' | 'error'>): { title: string; message: string; details: string } {
  const raw = d.error ?? ''
  const is = (re: RegExp) => re.test(raw)
  const pick = (title: string, message: string) => ({ title, message, details: raw || (d.state === 'failed' ? 'No details' : '') })
  // A server answering "too many requests": the download waits as long as it asks, then carries on.
  if (d.state === 'waiting' && is(/\bbusy\b|too many/i)) return pick('The server is busy', 'It carries on by itself in a moment.')
  if (d.state === 'waiting' || is(/waiting for a connection/i)) return pick('Waiting for a connection', 'It carries on by itself when you’re back online.')
  if (is(/missing/i)) return pick('The downloaded file is missing', 'Delete it, then download it again.')
  if (is(/disk is full|ENOSPC/i)) return pick('Not enough space', 'Free some space on this computer, then try again.')
  if (is(/connect real-debrid|in settings › servers/i)) return pick('Downloads need Real-Debrid or Vela Tunnel', 'Connect one in Settings › Servers, then try again.')
  if (is(/tunnel needs an update|needs an update/i)) return pick('Vela Tunnel needs an update', 'Install the latest Vela Tunnel on the computer it runs on, then try again.')
  if (is(/password can.t download/i)) return pick('This Vela Tunnel password can’t download', 'Ask the tunnel’s owner to allow downloads for it.')
  if (is(/no longer has this file|expired/i)) return pick('This file isn’t available any more', 'Delete it, then download another source.')
  if (is(/imdb/i)) return pick('This title can’t be downloaded', 'There’s no file for it on this server.')
  if (is(/live stream|nothing to download|can.t be downloaded/i)) return pick('This stream can’t be downloaded', 'Try another server.')
  if (is(/slow down|keeps refusing|refused/i)) return pick('The server isn’t sending this file', 'Try again later.')
  if (is(/right size|wrong part|from the start|carry on|starts again/i)) return pick('The download didn’t finish properly', 'Try again. If it happens again, delete it and download it again.')
  if (is(/connection dropped|stopped sending|sent nothing/i)) return pick('The connection dropped', 'Try again.')
  return pick('Couldn’t download', 'Try again, or download another source.')
}

/** Whether there is a connection, following the system's online and offline events. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])
  return online
}
