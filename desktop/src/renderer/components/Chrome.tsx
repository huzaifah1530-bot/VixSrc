// Window chrome: the toolbar (which is also the title bar), the sidebar and,
// where the system doesn't draw them, the window controls.
// On Windows the main process asks for Windows' own caption buttons over the
// top-right corner (titleBarOverlay), so the toolbar only leaves room for them.
import { useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from './Icon'
import { useNav, useSearch, useRefresh, type Route } from '@/stores/ui'
import { useSettings, type ContentFilter } from '@/stores/settings'
import { useLibrary } from '@/stores/library'
import { cx } from '@/lib/format'
import { scrollBehavior } from '@/lib/motion'
import { useLink } from '@/stores/link'
import { useOffline } from '@/stores/offline'

/** True where the system draws the window's caption buttons (Windows). */
export const systemCaptionButtons = () => window.vela?.platform === 'win32'

/** Marks the window as inactive (for dimmed chrome) and the platform (for layout), on <body>. */
export function useWindowFocusClass() {
  useEffect(() => {
    document.body.classList.add(`platform-${window.vela?.platform ?? 'web'}`)
    const update = () => document.body.classList.toggle('window-inactive', !document.hasFocus())
    update()
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    return () => { window.removeEventListener('focus', update); window.removeEventListener('blur', update) }
  }, [])
}

/** Drawn window controls, only where the system doesn't provide them (frameless on macOS and Linux). `maximize`: false
 *  for a fixed-size window (Settings), whose maximise button is greyed out. */
export function WindowControls({ maximize = true }: { maximize?: boolean }) {
  // Android windows have no caption buttons at all: the system owns closing and resizing.
  if (systemCaptionButtons() || window.vela?.platform === 'android') return null
  return (
    <div className="traffic" role="group" aria-label="Window controls">
      <button className="tl tl-close" aria-label="Close" onClick={() => window.vela.window.close()}><svg viewBox="0 0 12 12"><path d="M3.5 3.5l5 5M8.5 3.5l-5 5" /></svg></button>
      <button className="tl tl-min" aria-label="Minimise" onClick={() => window.vela.window.minimize()}><svg viewBox="0 0 12 12"><path d="M3 6h6" /></svg></button>
      <button className="tl tl-max" aria-label="Maximise" disabled={!maximize} onClick={() => window.vela.window.toggleMaximize()}><svg viewBox="0 0 12 12"><path d="M3.5 8.5V4.6l3.9 3.9zM8.5 3.5v3.9L4.6 3.5z" fill="currentColor" stroke="none" /></svg></button>
    </div>
  )
}

const sectionTitle = (r: Route, searching: boolean) =>
  searching && (r.name === 'home' || r.name === 'anime' || r.name === 'favorites') ? 'Search'
    : r.name === 'home' ? 'Home' : r.name === 'anime' ? 'Anime' : r.name === 'favorites' ? 'Favourites' : r.name === 'downloads' ? 'Downloads'
      : r.name === 'offline-details' ? r.title : r.item.title

export function Toolbar() {
  const { route, back, forward, index, stack } = useNav()
  const { query, setQuery, focusToken } = useSearch()
  const filter = useSettings(s => s.contentFilter)
  const setSettings = useSettings(s => s.set)
  const history = useLibrary(s => (route.name === 'anime' ? s.animeSearchHistory : s.searchHistory))
  const bump = useRefresh(s => s.bump)
  const inputRef = useRef<HTMLInputElement>(null)
  const [focused, setFocused] = useState(false)
  // No search box over an empty favourites page: there's nothing to search.
  const hasFavorites = useLibrary(s => s.favorites.length > 0)
  const searchable = route.name === 'home' || route.name === 'anime' || (route.name === 'favorites' && (hasFavorites || !!query))
  const searching = query.trim().length >= 2

  useEffect(() => { if (focusToken) { inputRef.current?.focus(); inputRef.current?.select() } }, [focusToken])
  const scrolled = useContentScrolled(route)

  return (
    <header className={cx('toolbar', scrolled > 0 && 'is-scrolled', scrolled > 1 && 'is-past-title')} onDoubleClick={e => { if (e.target === e.currentTarget) window.vela.window.toggleMaximize() }}>
      <div className="toolbar-nav">
        <button className="tb-btn" aria-label="Back" title="Back (Alt+Left)" disabled={index === 0} onClick={back}><Icon name="chevronLeft" /></button>
        <button className="tb-btn" aria-label="Forward" title="Forward (Alt+Right)" disabled={index >= stack.length - 1} onClick={forward}><Icon name="chevronRight" /></button>
      </div>
      {/* Pages with their own big title (or a title's logo) show it in the toolbar only once it has scrolled away. */}
      <h1 className={cx('toolbar-title clamp-1', ((route.name !== 'home' && route.name !== 'anime') || (searchable && searching)) && 'is-deferred')}>{sectionTitle(route, searchable && searching)}</h1>

      <div className="toolbar-spacer" />
      {route.name === 'home' && !query && (
        <Segmented<ContentFilter>
          label="Show"
          value={filter}
          onChange={v => setSettings({ contentFilter: v })}
          options={[{ value: 'all', label: 'All' }, { value: 'movie', label: 'Movies' }, { value: 'tv', label: 'TV shows' }]}
        />
      )}
      {searchable && (
        <div className={cx('search-field', focused && 'is-focused')}>
          <Icon name="search" size={14} />
          <input
            ref={inputRef}
            value={query}
            placeholder={route.name === 'anime' ? 'Search anime' : route.name === 'favorites' ? 'Search favourites' : 'Search movies and TV'}
            aria-label="Search"
            onChange={e => setQuery(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 150)}
            onKeyDown={e => { if (e.key === 'Escape') { setQuery(''); inputRef.current?.blur() } }}
          />
          {query && <button className="search-clear" aria-label="Clear search" title="Clear search" onClick={() => setQuery('')}><Icon name="close" size={11} /></button>}
          {focused && !query && history.length > 0 && route.name !== 'favorites' && (
            <div className="menu search-history glass-strong" role="listbox" aria-label="Recent searches">
              <div className="menu-label">Recent searches</div>
              {history.map(h => <button key={h} className="menu-item" role="option" aria-selected={false} onMouseDown={() => setQuery(h)}><Icon name="clock" size={13} />{h}</button>)}
            </div>
          )}
        </div>
      )}
      <ConnectButton />
      <button className="tb-btn" aria-label="Refresh" title="Refresh (Ctrl+R)" onClick={bump}><Icon name="refresh" /></button>
      <button className="tb-btn" aria-label="More" title="More" onClick={e => { const r = e.currentTarget.getBoundingClientRect(); window.vela.window.popupMenu(r.left, r.bottom + 6) }}><Icon name="ellipsis" /></button>
    </header>
  )
}

/**
 * Whether the page has scrolled under the toolbar. The toolbar is clear over the top of a page (so the picture
 * runs up to the window's edge) and takes a backing once content passes beneath it.
 */
function useContentScrolled(route: Route): 0 | 1 | 2 {
  // 0: at the top; 1: something is under the toolbar; 2: the page's own title (or picture) has scrolled away.
  const [depth, setDepth] = useState<0 | 1 | 2>(0)
  useEffect(() => {
    const onScroll = (e: Event) => {
      const t = e.target
      if (t instanceof HTMLElement && t.classList.contains('content')) setDepth(depthOf(t))
    }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => window.removeEventListener('scroll', onScroll, { capture: true })
  }, [])
  // A new page starts at the top.
  useEffect(() => { const c = document.querySelector<HTMLElement>('.content'); setDepth(c ? depthOf(c) : 0) }, [route])
  return depth
}

/** A page's big title is gone after about 90px; a details page's picture after about 220px. */
function depthOf(content: HTMLElement): 0 | 1 | 2 {
  const y = content.scrollTop
  const away = content.querySelector('.page-head') ? 90 : 220
  return y > away ? 2 : y > 8 ? 1 : 0
}

function ConnectButton() {
  const status = useLink(s => s.status)
  const live = (status?.devices ?? []).filter(d => d.connected)
  const label = live.length ? `Connected to ${live.map(d => d.name).join(', ')}` : 'Connect an iPhone'
  return (
    <button className={cx('tb-btn', live.length > 0 && 'is-linked')} aria-label={label} title={label} onClick={() => useLink.getState().openConnect()}>
      <Icon name="phone" />
      {live.length > 0 && <span className="tb-dot" aria-hidden="true" />}
    </button>
  )
}

export function Segmented<T extends string>({ value, onChange, options, label, small }: { value: T; onChange: (v: T) => void; options: { value: T; label: string; disabled?: boolean }[]; label?: string; small?: boolean }) {
  return (
    <div className={cx('segmented', small && 'small')} role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button key={o.value} role="radio" aria-checked={value === o.value} disabled={o.disabled} className={cx('seg', value === o.value && 'is-active')} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  )
}

/** The Downloads icon while something downloads: a ring that fills as it goes, around a down arrow. */
function DownloadRing({ fraction }: { fraction: number }) {
  const r = 6.5, c = 2 * Math.PI * r
  return (
    <svg className="download-ring" width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={`Downloading, ${Math.round(fraction * 100)}%`}>
      <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity=".22" strokeWidth="1.6" />
      <circle className="download-ring-arc" cx="8" cy="8" r={r} fill="none" strokeWidth="1.8" strokeLinecap="round"
        strokeDasharray={`${Math.max(0.04, fraction) * c} ${c}`} transform="rotate(-90 8 8)" />
      <path d="M8 4.8v5.4M5.9 8.3 8 10.4l2.1-2.1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function Sidebar() {
  const route = useNav(s => s.route)
  const stack = useNav(s => s.stack)
  const root = useNav(s => s.root)
  const collapsed = useSettings(s => s.sidebarCollapsed)
  const animeEnabled = useSettings(s => s.animeEnabled)
  const setQuery = useSearch(s => s.setQuery)
  const section = stack[0]?.name ?? route.name
  // Downloads is only there once something is downloaded (or while it's open).
  const downloads = useOffline(s => s.list.length)
  // How far the downloads still going are, together (null when none is): the icon becomes a ring that fills.
  const progress = useOffline(s => {
    const going = s.list.filter(d => d.state === 'downloading' || d.state === 'queued' || d.state === 'waiting')
    if (!going.length) return null
    const total = going.reduce((n, d) => n + (d.total || d.source.sizeBytes || 0), 0)
    return total > 0 ? Math.min(1, going.reduce((n, d) => n + d.bytes, 0) / total) : 0
  })
  const items: { route: Route; label: string; icon: IconName; key: string }[] = [
    { route: { name: 'home' }, label: 'Home', icon: 'home', key: 'Ctrl+1' },
    ...(animeEnabled ? [{ route: { name: 'anime' } as Route, label: 'Anime', icon: 'sparkles' as IconName, key: 'Ctrl+2' }] : []),
    { route: { name: 'favorites' }, label: 'Favourites', icon: 'heart', key: 'Ctrl+3' },
    ...(downloads > 0 || section === 'downloads' ? [{ route: { name: 'downloads' } as Route, label: 'Downloads', icon: 'download' as IconName, key: 'Ctrl+4' }] : [])
  ]

  return (
    <nav className={cx('sidebar', collapsed && 'is-collapsed')} aria-label="Sections">
      <WindowControls />
      <div className="sidebar-brand">{collapsed ? <span aria-label="Vela">V</span> : <span>Vela</span>}</div>
      <div className="sidebar-group">
        {items.map(i => (
          <button key={i.label} className={cx('sidebar-item', section === i.route.name && 'is-active')} aria-current={section === i.route.name ? 'page' : undefined}
            aria-label={collapsed ? i.label : undefined} title={collapsed ? `${i.label} (${i.key})` : undefined}
            onClick={() => { setQuery(''); root(i.route); document.querySelector('.content')?.scrollTo({ top: 0, behavior: scrollBehavior() }) }}>
            {i.route.name === 'downloads' && progress !== null
              ? <DownloadRing fraction={progress} />
              : <Icon name={i.icon} size={16} fill={section === i.route.name && i.icon !== 'download'} />}
            {!collapsed && <span>{i.label}</span>}
            {i.route.name === 'downloads' && progress !== null && !collapsed && <span className="sidebar-percent tabular">{Math.round(progress * 100)}%</span>}
          </button>
        ))}
      </div>
      <div className="sidebar-footer">
        <button className="sidebar-item" aria-label={collapsed ? 'Settings' : undefined} title={collapsed ? 'Settings (Ctrl+,)' : undefined} onClick={() => window.vela.window.openSettings()}>
          <Icon name="gear" size={16} />{!collapsed && <span>Settings</span>}
        </button>
        <button className="sidebar-item" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={`${collapsed ? 'Expand' : 'Collapse'} sidebar (Ctrl+\\)`} onClick={() => useSettings.getState().set({ sidebarCollapsed: !collapsed })}>
          <Icon name="sidebar" size={16} />{!collapsed && <span>Collapse</span>}
        </button>
      </div>
    </nav>
  )
}
