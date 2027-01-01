import { useEffect } from 'react'
import type { MenuCommand } from '@shared/types'
import { Sidebar, Toolbar, useWindowFocusClass } from './components/Chrome'
import { ContextMenuHost, Toast } from './components/Media'
import { Ambient } from './components/Ambient'
import { HomePage } from './features/home/HomePage'
import { AnimePage } from './features/anime/AnimePage'
import { AnimeDetailsPage } from './features/anime/AnimeDetailsPage'
import { DetailsPage } from './features/details/DetailsPage'
import { FavoritesPage } from './features/favorites/FavoritesPage'
import { Player } from './features/player/Player'
import { useNav, useRefresh, useSearch, toastError } from './stores/ui'
import { useSettings } from './stores/settings'
import { usePlayer } from './stores/player'
import { exportBackup, importBackup } from './lib/backup'
import { normalize, tmdb, type RawTmdbItem } from './lib/tmdb'
import { cx } from './lib/format'
import { ConnectDialog, OfferDialog } from './features/devices/DeviceDialogs'
import { startLinkClient } from './stores/link'
import { create } from 'zustand'
import { joinParty } from './lib/party'
import { FollowPrompt, JoinPartyDialog, PartyDock, StartPartyDialog } from './features/party/PartyPanel'
import { AboutDialog, checkForUpdates, UpdateDialog, useAbout, useUpdate } from './features/update/UpdateDialog'
import { ConfirmDialog } from './features/party/ConfirmDialog'
import { StatusPill } from './components/StatusPill'
import { requestSync } from './lib/syncStatus'
import { TitleSettingsHost } from './features/titlesettings/TitleSettingsDialog'
import { DownloadSetupHost } from './features/offline/SetupDialog'
import { AnimeSetupHost } from './features/offline/AnimeSetupDialog'
import { DownloadDialogsHost } from './features/offline/DownloadDialogs'
import { DownloadsPage } from './features/offline/DownloadsPage'
import { OfflineDetailsPage } from './features/offline/OfflineDetailsPage'
import { SettingsOverlay } from './features/settings/SettingsOverlay'
import { useSettingsOverlay } from './features/settings/overlayState'
import { closeTopLayer } from './lib/topLayer'

const useJoinDialog = create<{ open: boolean }>(() => ({ open: false }))

function runCommand(cmd: MenuCommand) {
  const nav = useNav.getState()
  const player = usePlayer.getState()
  // Browsing while a video is open shrinks it into the mini-player.
  const playerOpen = player.open && !player.minimized && !player.docked
  switch (cmd) {
    case 'home': case 'anime': case 'favorites': case 'downloads':
      if (cmd === 'anime' && !useSettings.getState().animeEnabled) return
      if (playerOpen) player.minimize()
      useSearch.getState().setQuery(''); nav.root({ name: cmd }); break
    case 'search': if (!playerOpen) useSearch.getState().focus(); break
    case 'refresh': useRefresh.getState().bump(); requestSync(); break
    case 'toggle-sidebar': useSettings.getState().set({ sidebarCollapsed: !useSettings.getState().sidebarCollapsed }); break
    // A layer over the window (Android's Settings) closes before Back moves through pages.
    case 'back': if (closeTopLayer()) break; if (playerOpen) player.minimize(); else nav.back(); break
    case 'forward': nav.forward(); break
    case 'settings': window.vela.window.openSettings(); break
    case 'export': exportBackup(); break
    case 'import': importBackup(); break
    case 'about': useAbout.setState({ open: true }); break
    case 'check-updates': void checkForUpdates(); break
    case 'join-party': useJoinDialog.setState({ open: true }); break
    case 'play-pause': case 'fullscreen': break // handled by the player's own key handler
  }
}

async function openById(id: string) {
  for (const type of ['movie', 'tv'] as const) {
    try {
      const raw = await tmdb<RawTmdbItem>(`/${type}/${id}`)
      const item = normalize(raw, type)
      if (item) { useNav.getState().push({ name: 'details', item }); return }
    } catch { /* try the other type */ }
  }
  toastError({ title: 'Couldn’t open that link', where: 'Opening a link', doing: `Finding title ${id}`, details: `No movie or show with id ${id}` })
}

export function App() {
  const route = useNav(s => s.route)
  const collapsed = useSettings(s => s.sidebarCollapsed)
  const perf = useSettings(s => s.performanceMode)
  const ultra = useSettings(s => s.ultraPerformanceMode)
  const noMotion = useSettings(s => s.reduceAnimations)
  const animeEnabled = useSettings(s => s.animeEnabled)
  const playerOpen = usePlayer(s => s.open && !s.minimized && !s.docked)
  const miniPlayer = usePlayer(s => s.open && s.minimized)
  const playerMounted = usePlayer(s => s.open)
  const joinOpen = useJoinDialog(s => s.open)
  // Android only: Settings is drawn over this window (desktop opens a window of its own and this stays false). The
  // window behind is inert, and Settings shows its own toasts and status, as its window does on desktop.
  const settingsOver = useSettingsOverlay(s => s.phase !== 'closed')
  useWindowFocusClass()

  useEffect(() => {
    document.body.classList.toggle('perf', perf && !ultra)
    document.body.classList.toggle('ultra', ultra)
  }, [perf, ultra])
  useEffect(() => { document.body.classList.toggle('no-motion', noMotion) }, [noMotion])

  // Leaving the anime section when anime is switched off.
  useEffect(() => {
    if (!animeEnabled && (route.name === 'anime' || route.name === 'anime-details')) useNav.getState().root({ name: 'home' })
  }, [animeEnabled, route.name])

  useEffect(() => startLinkClient(), [])

  // While anything scrolls, hover effects and preview timers are paused
  // (body.is-scrolling) so the GPU only has to move pixels, not restyle cards.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    const onScroll = () => {
      if (!t) document.body.classList.add('is-scrolling')
      clearTimeout(t)
      t = setTimeout(() => { document.body.classList.remove('is-scrolling'); t = undefined }, 140)
    }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => { window.removeEventListener('scroll', onScroll, { capture: true }); clearTimeout(t) }
  }, [])

  useEffect(() => {
    const offs = [
      window.vela.on('menu', runCommand),
      window.vela.on('open-tmdb-id', openById),
      window.vela.on('open-party', link => { joinParty(link) }),
      (window.vela.pendingParty().then(l => { if (l) joinParty(l) }), () => {}),
      window.vela.on('update-check-result', r => { if (r.updateAvailable) useUpdate.setState({ result: r }) }),
      // Android's back button and gesture (never sent on desktop). Answered at once: true when something here closed or
      // went back, false at Home with nothing open, so Android leaves the app without waiting.
      window.vela.on('back', answer => {
        if (closeTopLayer()) return answer(true)
        if (document.fullscreenElement) { void document.exitFullscreen().catch(() => {}); return answer(true) }
        const player = usePlayer.getState(), nav = useNav.getState()
        if (player.open && !player.minimized && !player.docked) { player.minimize(); return answer(true) }
        if (nav.index > 0) { nav.back(); return answer(true) }
        if (nav.route.name !== 'home') { runCommand('home'); return answer(true) }
        answer(false)
      })
    ]
    return () => offs.forEach(o => o())
  }, [])

  // Keyboard shortcuts (the app menu lists them; it's popped from the toolbar).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase()
      if (e.ctrlKey && !e.shiftKey && !e.altKey) {
        const map: Record<string, MenuCommand> = { j: 'join-party', '1': 'home', '2': 'anime', '3': 'favorites', '4': 'downloads', f: 'search', k: 'search', '\\': 'toggle-sidebar', ',': 'settings', r: 'refresh', e: 'export', o: 'import' }
        if (map[k]) { e.preventDefault(); runCommand(map[k]) }
      } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault(); runCommand(e.key === 'ArrowLeft' ? 'back' : 'forward')
      } else if (e.key === 'BrowserBack') runCommand('back')
    }
    const onMouse = (e: MouseEvent) => { if (e.button === 3) runCommand('back'); if (e.button === 4) runCommand('forward') }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouse)
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mouseup', onMouse) }
  }, [])

  return (<>
    <div className={cx('app', collapsed && 'sidebar-collapsed', miniPlayer && 'has-mini-player')} inert={settingsOver}>
      <Ambient />
      <Sidebar />
      <div className="main" inert={playerOpen}>
        <Toolbar />
        <div className="content" key={JSON.stringify(route.name === 'details' || route.name === 'anime-details' ? route.item.tmdbId : route.name === 'offline-details' ? route.key : route.name)}>
          {route.name === 'home' && <HomePage />}
          {route.name === 'anime' && <AnimePage />}
          {route.name === 'favorites' && <FavoritesPage />}
          {route.name === 'downloads' && <DownloadsPage />}
          {route.name === 'offline-details' && <OfflineDetailsPage keyName={route.key} />}
          {route.name === 'details' && <DetailsPage item={route.item} />}
          {route.name === 'anime-details' && <AnimeDetailsPage item={route.item} />}
        </div>
      </div>
      {playerMounted && <Player />}
      {!playerOpen && <PartyDock />}
      <FollowPrompt />
      <ConfirmDialog />
      <StartPartyDialog />
      <ConnectDialog />
      <OfferDialog />
      <UpdateDialog />
      <AboutDialog />
      {joinOpen && <JoinPartyDialog onClose={() => useJoinDialog.setState({ open: false })} />}
      <TitleSettingsHost />
      <DownloadSetupHost />
      <AnimeSetupHost />
      <DownloadDialogsHost />
      <ContextMenuHost />
      {!settingsOver && <Toast />}
      {!settingsOver && <StatusPill />}
    </div>
    {window.vela.platform === 'android' && <SettingsOverlay />}
  </>)
}
