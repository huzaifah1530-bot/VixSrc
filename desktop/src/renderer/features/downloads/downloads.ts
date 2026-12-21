// Wording and bookkeeping for downloads to Real-Debrid, shared by the Download dialog (main window) and the
// Downloads pane (Settings › Torrentio). Mirrors the iOS app (DownloadText, DownloadLibrary).
import { useEffect, useState } from 'react'
import type { DebridTorrent, DownloadCandidate, DownloadInfo } from '@shared/types'
import { MAX_DOWNLOADS } from '@shared/sync'
import { isTorrentio, useSettings } from '@/stores/settings'

export const FAILED = new Set(['error', 'virus', 'dead', 'magnet_error'])
export const isFinished = (t: DebridTorrent) => t.status === 'downloaded'
export const isFailed = (t: DebridTorrent) => FAILED.has(t.status)

export function statusText(t: DebridTorrent): string {
  switch (t.status) {
    case 'magnet_conversion': return 'Reading the torrent…'
    case 'waiting_files_selection': return 'Waiting for files to be chosen'
    case 'queued': return 'Queued on Real-Debrid'
    case 'downloading': return 'Downloading'
    case 'compressing': case 'uploading': return 'Finishing up…'
    case 'downloaded': return 'Ready to play'
    case 'dead': return 'Failed: nobody is sharing it'
    case 'virus': return 'Failed: Real-Debrid flagged it'
    case 'error': case 'magnet_error': return 'Failed'
    default: return t.status
  }
}

export function timeLeft(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  if (seconds < 60) return `${Math.ceil(seconds)} s`
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`
  const h = Math.floor(seconds / 3600), m = Math.round((seconds % 3600) / 60)
  return m ? `${h} h ${m} min` : `${h} h`
}

/** "45 % · 3.2 MB/s · 12 min left · 24 seeders" (the parts that are known). */
export function progressLine(t: DebridTorrent): string {
  const parts = [`${Math.floor(t.progress)} %`]
  if (t.speed && t.speed > 0) {
    parts.push(t.speed >= 1_048_576 ? `${(t.speed / 1_048_576).toFixed(1)} MB/s` : `${Math.round(t.speed / 1024)} KB/s`)
    const left = timeLeft((t.bytes * Math.max(0, 1 - t.progress / 100)) / t.speed)
    if (left) parts.push(`${left} left`)
  }
  if (t.seeders !== undefined) parts.push(t.seeders === 1 ? '1 seeder' : `${t.seeders} seeders`)
  return parts.join(' · ')
}

/** For a file on the Download page: on Real-Debrid already, or how many share it. */
export function availability(c: DownloadCandidate): { text: string; tone: 'good' | 'ok' | 'bad' } {
  if (c.cached) return { text: 'On Real-Debrid', tone: 'good' }
  if (c.seeders === undefined) return { text: 'Seeders unknown', tone: 'ok' }
  if (c.seeders === 0) return { text: 'No seeders', tone: 'bad' }
  return { text: c.seeders === 1 ? '1 seeder' : `${c.seeders} seeders`, tone: c.seeders >= 3 ? 'ok' : 'bad' }
}

/** Average bitrate in Mbps, from a file's size and the title's (or episode's) runtime in minutes. */
export const mbpsOf = (bytes?: number, minutes?: number | null) =>
  bytes && minutes && minutes > 0 ? (bytes * 8) / (minutes * 60) / 1e6 : undefined

/** "Season 2 · 10 episodes", "Season 2 · Episode 3", or null for a movie. */
export function downloadDetail(info: DownloadInfo): string | null {
  if (info.type !== 'tv' || info.season === undefined) return null
  const eps = info.episodes ?? []
  if (eps.length === 1) return `Season ${info.season} · Episode ${eps[0]}`
  if (eps.length > 1) return `Season ${info.season} · ${eps.length} episodes`
  return `Season ${info.season}`
}

/**
 * Remembers which title a torrent is for (synced). A torrent asked for again (more episodes of the same season
 * pack) keeps the episodes it had.
 */
export function rememberDownload(hash: string, info: DownloadInfo) {
  const all = { ...useSettings.getState().downloads }
  const old = all[hash]
  const merged: DownloadInfo = old && old.type === info.type && old.tmdbId === info.tmdbId && old.season === info.season
    ? { ...info, episodes: [...new Set([...(old.episodes ?? []), ...(info.episodes ?? [])])].sort((a, b) => a - b) }
    : info
  delete all[hash]
  all[hash] = merged
  // Oldest first in insertion order: keep the most recent ones.
  const keys = Object.keys(all)
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_DOWNLOADS))) delete all[k]
  useSettings.getState().set({ downloads: all })
}

export function forgetDownload(hash: string) {
  const all = { ...useSettings.getState().downloads }
  if (!all[hash]) return
  delete all[hash]
  useSettings.getState().set({ downloads: all })
}

let debridCheck: { at: number; connected: Promise<boolean> } | null = null
/**
 * Whether a Real-Debrid account is connected on this PC (asked once a minute at most). Download buttons only show
 * with one, and with a Torrentio server in the list. A Vela Tunnel password that can't start downloads doesn't count.
 */
export function useCanDownload(): boolean {
  const hasTorrentio = useSettings(s => s.servers.some(isTorrentio))
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    if (!hasTorrentio) return
    if (!debridCheck || Date.now() - debridCheck.at > 60_000) {
      debridCheck = { at: Date.now(), connected: window.vela.debrid.status().then(s => s.connected && s.tunnel?.allowDownloads !== false).catch(() => false) }
    }
    let live = true
    debridCheck.connected.then(c => { if (live) setConnected(c) })
    return () => { live = false }
  }, [hasTorrentio])
  return hasTorrentio && connected
}

/** Opens Settings on the Torrentio pane (its Downloads). */
export function openDownloadsPane() {
  localStorage.setItem(SETTINGS_PANE_KEY, 'torrentio')
  window.vela.window.openSettings()
}
/** The pane the Settings window should show next (read and cleared by it). */
export const SETTINGS_PANE_KEY = 'vela_settings_pane'
