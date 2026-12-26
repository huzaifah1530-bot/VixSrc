// Downloads on this PC, as main reports them (main/offline/downloads.ts). The list is fetched once and again
// whenever main says something changed, so every page shows the same progress.
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { MediaItem, MediaType, OfflineDownload, OfflineTitle } from '@shared/types'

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

export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) return '0 MB'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb < 10 ? gb.toFixed(2) : gb.toFixed(1)} GB`
  const mb = bytes / 1024 ** 2
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
}

/** "24.6 MB/s" or "6.1 Mbps"-style speed in bytes. */
export const formatSpeed = (bytesPerSec: number) => `${formatBytes(bytesPerSec)}/s`

/** A rough time left: "About 12 min", "About 1 h 20 min", "Less than a minute". */
export function formatEta(seconds: number | null, rough = true): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null
  if (seconds < 60) return rough ? 'Less than a minute' : `${Math.max(1, Math.round(seconds))} s`
  const min = Math.round(seconds / 60)
  const text = min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`
  return rough ? `About ${text}` : text
}

/** One line for a download that isn't finished: where it's at. */
export function stateLine(d: OfflineDownload): string {
  switch (d.state) {
    case 'queued': return d.bytes > 0 ? `Queued · ${Math.round(fractionOf(d) * 100)}%` : 'Queued'
    case 'paused': return `Paused · ${Math.round(fractionOf(d) * 100)}%`
    case 'waiting': return d.error ?? 'Waiting…'
    case 'failed': return d.error ?? 'Stopped'
    case 'done': return 'Downloaded'
    case 'downloading': {
      const eta = formatEta(d.eta)
      return d.total > 0 ? `${eta ? `${eta} left` : 'Starting…'}` : 'Starting…'
    }
  }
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
