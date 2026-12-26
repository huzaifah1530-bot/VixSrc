// Backup document shared with the iOS app (AppStore.Backup, version 1).
import type { MediaItem, WatchProgress } from '@shared/types'
import { useLibrary } from '@/stores/library'
import { CAPTION_SIZES, DEFAULT_SERVERS, SEEK_OPTIONS, useSettings } from '@/stores/settings'
import { toast, toastError } from '@/stores/ui'
import { uuid } from './format'

// Swift's .iso8601 strategy rejects fractional seconds.
const iso = (d?: string | null) => (d ? new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined)
const savedCaptionPreference = () => {
  try { return JSON.parse(localStorage.getItem('vela_caption_preference') ?? 'null') }
  catch { return null }
}

export function buildBackup(): string {
  const s = useSettings.getState(), l = useLibrary.getState()
  const item = (i: MediaItem) => ({ ...i, updatedAt: iso(i.updatedAt) })
  const doc = {
    app: 'Vela',
    version: 1,
    exportedAt: iso(new Date().toISOString()),
    credential: s.credential,
    favorites: l.favorites.map(item),
    recents: l.recents.map(item),
    watchProgress: l.watchProgress.map(p => ({ ...p, lastWatchedAt: iso(p.lastWatchedAt) })),
    searchHistory: l.searchHistory,
    animeSearchHistory: l.animeSearchHistory,
    seekInterval: s.seekInterval,
    animeEnabled: s.animeEnabled,
    servers: s.servers,
    animeServers: s.animeServers,
    contentFilter: s.contentFilter,
    cardSize: s.cardSize,
    performanceMode: s.performanceMode,
    ultraPerformanceMode: s.ultraPerformanceMode,
    reduceAnimations: s.reduceAnimations,
    autoSkipIntro: s.autoSkipIntro,
    introOverrides: s.introOverrides,
    captionScale: s.captionScale,
    captionPreference: savedCaptionPreference(),
    volume: s.volume,
    muted: s.muted,
    sidebarCollapsed: s.sidebarCollapsed
  }
  return JSON.stringify(doc, null, 2)
}

/** The backup's contents, or an error saying why the file can't be one. */
export function readBackup(text: string): any {
  let b: any
  try { b = JSON.parse(text) } catch (err) { throw new Error(`Not JSON: ${(err as Error).message}`) }
  if (b?.app !== 'Vela') throw new Error(`The file's "app" field is ${JSON.stringify(b?.app ?? null)}, not "Vela"`)
  return b
}

export function applyBackup(text: string) {
  const b = readBackup(text)
  const servers = (list: any[] | undefined) => (list ?? []).filter(x => x?.name && x?.base).map(x => ({ id: String(x.id ?? uuid()), name: String(x.name), base: String(x.base) }))
  useLibrary.getState().replaceAll({
    favorites: (b.favorites ?? []) as MediaItem[],
    recents: (b.recents ?? []) as MediaItem[],
    watchProgress: (b.watchProgress ?? []) as WatchProgress[],
    searchHistory: b.searchHistory ?? [],
    animeSearchHistory: b.animeSearchHistory ?? []
  })
  const regular = servers(b.servers)
  useSettings.getState().set({
    credential: b.credential ?? '',
    servers: regular.length ? regular : DEFAULT_SERVERS,
    animeServers: servers(b.animeServers),
    animeEnabled: b.animeEnabled ?? true,
    seekInterval: SEEK_OPTIONS.includes(b.seekInterval) ? b.seekInterval : 10,
    contentFilter: ['all', 'movie', 'tv'].includes(b.contentFilter) ? b.contentFilter : 'all',
    cardSize: b.cardSize === 'compact' ? 'compact' : 'large',
    performanceMode: !!b.performanceMode,
    ultraPerformanceMode: !!b.ultraPerformanceMode,
    ...(typeof b.reduceAnimations === 'boolean' ? { reduceAnimations: b.reduceAnimations } : {}),
    ...(typeof b.autoSkipIntro === 'boolean' ? { autoSkipIntro: b.autoSkipIntro } : {}),
    ...(b.introOverrides && typeof b.introOverrides === 'object' && !Array.isArray(b.introOverrides) ? { introOverrides: b.introOverrides } : {}),
    ...(CAPTION_SIZES.some(x => x.v === b.captionScale) ? { captionScale: b.captionScale } : {}),
    ...(typeof b.volume === 'number' && b.volume >= 0 && b.volume <= 1 ? { volume: b.volume } : {}),
    ...(typeof b.muted === 'boolean' ? { muted: b.muted } : {}),
    ...(typeof b.sidebarCollapsed === 'boolean' ? { sidebarCollapsed: b.sidebarCollapsed } : {})
  })
  if (b.captionPreference && ['off', 'external', 'hls'].includes(b.captionPreference.kind)) {
    localStorage.setItem('vela_caption_preference', JSON.stringify(b.captionPreference))
  }
}

export async function exportBackup() {
  const date = new Date().toISOString().slice(0, 10)
  if (await window.vela.saveFile(`Vela Backup ${date}.json`, buildBackup())) toast('Backup exported')
}

/**
 * Opens a backup file and, after saying what it replaces, applies it. `confirm` asks the question; the main window
 * passes its dialog, the Settings window its own.
 */
export async function importBackup(confirm?: (title: string, message: string, label: string) => Promise<boolean>) {
  const text = await window.vela.openFile()
  if (!text) return
  try { readBackup(text) } catch (err) {
    toastError({ title: 'That file isn’t a Vela backup', message: 'Choose a file made with Export backup.', where: 'Import backup', doing: 'Reading the backup file', details: err })
    return
  }
  const ask = confirm ?? (await import('@/features/party/ConfirmDialog')).confirmAction
  const ok = await ask('Replace everything with this backup?', 'Your favourites, watch history, servers and settings on this computer are replaced by the ones in the backup.', 'Replace')
  if (!ok) return
  try { applyBackup(text); toast('Backup imported') } catch (err) {
    toastError({ title: 'Couldn’t import the backup', where: 'Import backup', doing: 'Applying the backup', details: err })
  }
}
