import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MediaItem, MediaRow } from '@shared/types'
import { Icon, type IconName } from './Icon'
import { imageUrl, isAnimeCatalog } from '@/lib/tmdb'
import { progressFor, progressFraction, useIsFavorite, useLibrary } from '@/stores/library'
import { useSettings } from '@/stores/settings'
import { toast, useToast } from '@/stores/ui'
import { cx, episodeText, timeLeftText } from '@/lib/format'
import { scrollBehavior } from '@/lib/motion'
import { copyReport, type ErrorReport } from '@/lib/errorReport'

// ── Context menu ──────────────────────────────────────────────────────
export interface MenuAction { label: string; onSelect: () => void; danger?: boolean; separator?: boolean }
type MenuState = { x: number; y: number; actions: MenuAction[] } | null
let openMenu: (m: MenuState) => void = () => {}

export function showContextMenu(e: React.MouseEvent, actions: MenuAction[]) {
  e.preventDefault()
  openMenu({ x: e.clientX, y: e.clientY, actions })
}

export function ContextMenuHost() {
  const [menu, setMenu] = useState<MenuState>(null)
  const ref = useRef<HTMLDivElement>(null)
  openMenu = setMenu
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { close(); return }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
      const i = items.indexOf(document.activeElement as HTMLButtonElement)
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', key)
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus()
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('blur', close); window.removeEventListener('keydown', key) }
  }, [menu])
  if (!menu) return null
  const x = Math.min(menu.x, window.innerWidth - 230), y = Math.min(menu.y, window.innerHeight - menu.actions.length * 32 - 16)
  return (
    <div ref={ref} className="menu context-menu glass-strong" role="menu" style={{ left: x, top: y }} onMouseDown={e => e.stopPropagation()}>
      {menu.actions.map((a, i) => (
        <div key={i}>
          {a.separator && <div className="menu-sep" />}
          <button role="menuitem" className={cx('menu-item', a.danger && 'is-danger')} onClick={() => { setMenu(null); a.onSelect() }}>{a.label}</button>
        </div>
      ))}
    </div>
  )
}

// ── Popover menu (Season, Server, Captions etc.) ───────────────────────
export function MenuButton({ label, icon, children, align = 'right', className }: { label: ReactNode; icon?: IconName; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; className?: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key, true)
    return () => { window.removeEventListener('mousedown', down); window.removeEventListener('keydown', key, true) }
  }, [open])
  return (
    <div className={cx('menu-anchor', className)} ref={ref}>
      <button className={cx('select-btn', open && 'is-open')} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {icon && <Icon name={icon} size={14} />}<span>{label}</span><Icon name="chevronDown" size={12} />
      </button>
      {open && <div className={cx('menu popover glass-strong', align === 'left' && 'is-left')} role="menu">{children(() => setOpen(false))}</div>}
    </div>
  )
}

export function MenuItem({ selected, onSelect, children, disabled }: { selected?: boolean; onSelect: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button role="menuitemradio" aria-checked={!!selected} disabled={disabled} className="menu-item" onClick={onSelect}>
      <span className="menu-check">{selected && <Icon name="check" size={12} />}</span>{children}
    </button>
  )
}

// ── Poster card + row ─────────────────────────────────────────────────
// The rendered poster width, from --poster-w in tokens.css (sidebar taken as ~216px), so large windows pick a
// sharp enough image. Kept a little generous for the hover scale.
const POSTER_SIZES = 'clamp(140px, calc(52px + 8vw), 292px)'
const POSTER_SIZES_COMPACT = 'clamp(110px, calc(40px + 6.3vw), 228px)'

export function PosterCard({ item, onOpen, onPlay, showProgress }: { item: MediaItem; onOpen: (i: MediaItem) => void; onPlay?: (i: MediaItem) => void; showProgress?: boolean }) {
  const favorite = useIsFavorite(item)
  // Continue watching: the bar and the time left, read from the saved position.
  const watch = useLibrary(s => (showProgress ? progressFor(s.watchProgress, item) : undefined))
  const progress = progressFraction(watch)
  const toggleFavorite = useLibrary(s => s.toggleFavorite)
  const removeFromHistory = useLibrary(s => s.removeFromHistory)
  const compact = useSettings(s => s.cardSize === 'compact')
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [preview, setPreview] = useState<DOMRect | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(hoverTimer.current), [])
  // Posters render at 110-280px depending on the window; the browser picks from these with POSTER_SIZES.
  const src = imageUrl(item.posterPath, 'w342')
  const srcSet = item.posterPath && !item.posterPath.startsWith('http')
    ? `${imageUrl(item.posterPath, 'w185')} 185w, ${imageUrl(item.posterPath, 'w342')} 342w, ${imageUrl(item.posterPath, 'w500')} 500w`
    : undefined
  const meta = isAnimeCatalog(item) ? item.year : [item.type === 'movie' ? 'Movie' : 'TV', item.year].filter(Boolean).join(' · ')
  const resume = showProgress && item.resumeEpisode != null && item.type === 'tv'
    ? (isAnimeCatalog(item) ? `Episode ${item.resumeEpisode}` : episodeText(item.resumeSeason, item.resumeEpisode))
    : null
  const left = watch && progress > 0 && progress < 0.98 ? timeLeftText(watch.duration - watch.position) : null
  const line = showProgress ? [resume, left].filter(Boolean).join(' · ') || meta : meta

  /** Shared by the card and its enlarged preview, so right-click works on both. */
  const menuActions = (): MenuAction[] => {
    // Read on demand instead of subscribing every card to the history list.
    const inHistory = useLibrary.getState().recents.some(r => r.tmdbId === item.tmdbId && r.type === item.type)
    return [
      ...(onPlay ? [{ label: showProgress && progress > 0 ? 'Resume' : 'Play', onSelect: () => onPlay(item) }] : []),
      { label: 'Open', onSelect: () => onOpen(item) },
      { label: favorite ? 'Remove from favourites' : 'Add to favourites', separator: true, onSelect: () => toast(toggleFavorite(item) ? 'Added to favourites' : 'Removed from favourites') },
      ...(inHistory ? [{ label: 'Remove from Continue watching', danger: true, onSelect: () => removeFromHistory(item) }] : [])
    ]
  }

  return (
    <>
    <button
      className={cx('poster', compact && 'is-compact')}
      onMouseEnter={e => {
        const el = e.currentTarget
        clearTimeout(hoverTimer.current)
        hoverTimer.current = setTimeout(() => setPreview(el.getBoundingClientRect()), 600)
      }}
      onMouseLeave={() => clearTimeout(hoverTimer.current)}
      onMouseDown={() => clearTimeout(hoverTimer.current)}
      onClick={() => onOpen(item)}
      onContextMenu={e => showContextMenu(e, menuActions())}
      aria-label={`${item.title}${line ? ', ' + line : ''}`}
    >
      <div className={cx('poster-art', !loaded && src && !failed && 'is-loading')}>
        {src && !failed
          ? <img src={src} srcSet={srcSet} sizes={compact ? POSTER_SIZES_COMPACT : POSTER_SIZES} alt="" loading="lazy" decoding="async" draggable={false} className={cx(loaded && 'is-loaded')} onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />
          : <PosterFallback title={item.title} type={item.type} />}
        {favorite && <span className="poster-badge" aria-label="Favourite"><Icon name="heart" size={11} fill /></span>}
        {progress > 0 && <div className="progress"><div style={{ width: `${progress * 100}%` }} /></div>}
      </div>
      <div className="poster-title clamp-1">{item.title}</div>
      <div className="poster-meta clamp-1">{line}</div>
    </button>
    {preview && createPortal(
      <PosterPreview item={item} rect={preview} meta={line} progress={progress} favorite={favorite}
        playLabel={showProgress && progress > 0 ? 'Resume' : 'Play'}
        onClose={() => setPreview(null)}
        onContextMenu={e => showContextMenu(e, menuActions())}
        onOpen={() => { setPreview(null); onOpen(item) }}
        onPlay={() => { setPreview(null); (onPlay ?? onOpen)(item) }}
        onFavorite={() => toast(toggleFavorite(item) ? 'Added to favourites' : 'Removed from favourites')} />,
      document.body
    )}
    </>
  )
}

/** A poster with no artwork: the title, set on a quiet panel with the kind of title as a glyph. */
export function PosterFallback({ title, type }: { title: string; type?: string }) {
  return (
    <div className="poster-fallback">
      <Icon name={type === 'movie' ? 'film' : 'tv'} size={22} />
      <span className="clamp-3">{title}</span>
    </div>
  )
}

/** Enlarged card shown after hovering a poster for 0.6s. */
function PosterPreview({ item, rect, meta, progress, favorite, playLabel, onClose, onContextMenu, onOpen, onPlay, onFavorite }: {
  item: MediaItem; rect: DOMRect; meta: string; progress: number; favorite: boolean; playLabel: string
  onClose: () => void; onContextMenu: (e: React.MouseEvent) => void; onOpen: () => void; onPlay: () => void; onFavorite: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const width = 340
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.left + rect.width / 2 - width / 2))
  const top = Math.max(12, Math.min(window.innerHeight - 380, rect.top + rect.height / 2 - 190))
  // The card is closed by where the pointer is, not by mouseleave: the card eases in from a
  // smaller size, and a leave fired against that shrunken box shut it as you reached for a button.
  useEffect(() => {
    const margin = 10
    const move = (e: MouseEvent) => {
      const height = ref.current?.offsetHeight ?? 380
      if (e.clientX < left - margin || e.clientX > left + width + margin || e.clientY < top - margin || e.clientY > top + height + margin) onClose()
    }
    window.addEventListener('mousemove', move)
    return () => window.removeEventListener('mousemove', move)
  }, [left, top, onClose])
  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('scroll', close, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('blur', close); window.removeEventListener('resize', close) }
  }, [onClose])
  const art = imageUrl(item.backdropPath || item.posterPath, 'w780')
  return (
    <div ref={ref} className="poster-preview glass-strong" style={{ left, top, width }} onContextMenu={onContextMenu} role="dialog" aria-label={item.title}>
      <button className="preview-art" onClick={onOpen} aria-label={`Open ${item.title}`}>
        {art && <img src={art} alt="" className={cx(isAnimeCatalog(item) && 'is-anime')} />}
        {progress > 0 && <div className="progress"><div style={{ width: `${progress * 100}%` }} /></div>}
      </button>
      <div className="preview-body">
        <div className="preview-title clamp-2">{item.title}</div>
        <div className="preview-meta">
          {item.rating ? <span><Icon name="star" size={10} fill />{item.rating.toFixed(1)}</span> : null}
          <span>{meta}</span>
        </div>
        <p className="preview-desc clamp-3">{item.description}</p>
        <div className="hero-actions">
          <button className="btn btn-primary small" onClick={onPlay}><Icon name="play" size={12} fill stroke={0} />{playLabel}</button>
          <button className="btn small" onClick={onOpen}>Details</button>
          <button className="btn btn-icon small" aria-label={favorite ? 'Remove from favourites' : 'Add to favourites'} title={favorite ? 'Remove from favourites' : 'Add to favourites'} onClick={onFavorite}><Icon name="heart" size={13} fill={favorite} /></button>
        </div>
      </div>
    </div>
  )
}

export function Row({ row, onOpen, onPlay, showProgress }: { row: MediaRow; onOpen: (i: MediaItem) => void; onPlay?: (i: MediaItem) => void; showProgress?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ start: true, end: false })
  const scroll = (dir: number) => scroller.current?.scrollBy({ left: dir * scroller.current.clientWidth * 0.85, behavior: scrollBehavior() })
  const measure = () => {
    const el = scroller.current
    if (!el) return
    setEdges({ start: el.scrollLeft <= 2, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 2 })
  }
  useEffect(() => { measure() }, [row.items.length])
  // Continue watching: when a newer title takes the first place (watched on another device, then synced),
  // bring the row back to the start so it's in view rather than hidden to the left of what was on screen.
  const first = row.items[0] ? row.items[0].type + row.items[0].tmdbId : ''
  const shownFirst = useRef(first)
  useEffect(() => {
    if (shownFirst.current === first) return
    shownFirst.current = first
    if (showProgress) scroller.current?.scrollTo({ left: 0, behavior: scrollBehavior() })
  }, [first, showProgress])
  return (
    <section className="row" aria-label={row.title}>
      <div className="row-head">
        <h2>{row.title}</h2>
        <div className="row-nav">
          <button className="tb-btn" aria-label={`Scroll ${row.title} left`} disabled={edges.start} onClick={() => scroll(-1)}><Icon name="chevronLeft" /></button>
          <button className="tb-btn" aria-label={`Scroll ${row.title} right`} disabled={edges.end} onClick={() => scroll(1)}><Icon name="chevronRight" /></button>
        </div>
      </div>
      <div className={cx('row-scroller no-scrollbar', !edges.start && 'fade-start', !edges.end && 'fade-end')} ref={scroller} onScroll={measure}>
        {row.items.map(i => <PosterCard key={i.type + i.tmdbId} item={i} onOpen={onOpen} onPlay={onPlay} showProgress={showProgress} />)}
      </div>
    </section>
  )
}

export function Grid({ items, onOpen, onPlay, showProgress }: { items: MediaItem[]; onOpen: (i: MediaItem) => void; onPlay?: (i: MediaItem) => void; showProgress?: boolean }) {
  return <div className="grid">{items.map(i => <PosterCard key={i.type + i.tmdbId} item={i} onOpen={onOpen} onPlay={onPlay} showProgress={showProgress} />)}</div>
}

/** A grid of poster-shaped placeholders while results load. */
export function SkeletonGrid({ count = 14 }: { count?: number }) {
  return (
    <div className="grid" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="poster"><div className="poster-art skeleton" /><div className="skeleton skeleton-line" /><div className="skeleton skeleton-line short" /></div>
      ))}
    </div>
  )
}

// ── Toasts, errors, empty states ──────────────────────────────────────
export function Toast() {
  const { message, report, hide, hold } = useToast()
  return (
    <div className={cx('toast glass-strong', message && 'is-visible', report && 'is-error')} role={report ? 'alert' : 'status'} aria-live="polite"
      onMouseEnter={() => hold(true)} onMouseLeave={() => hold(false)}>
      {report && <Icon name="alert" size={14} className="toast-icon" />}
      <span>{message}</span>
      {report && message && <CopyDetailsButton report={report} className="small quiet" />}
      {report && message && <button className="tb-btn small" aria-label="Dismiss" onClick={hide}><Icon name="close" size={12} /></button>}
    </div>
  )
}

/** Copies the error report (DESIGN.md, section 5) and says so for a moment. */
export function CopyDetailsButton({ report, className }: { report: ErrorReport; className?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const t = setTimeout(() => setState('idle'), 2000)
    return () => clearTimeout(t)
  }, [state])
  return (
    <button className={cx('btn', className)} onClick={async () => setState((await copyReport(report)) ? 'copied' : 'failed')}>
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={13} />
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Couldn’t copy' : 'Copy details'}
    </button>
  )
}

/** An error in a page or panel: what happened, what to do, Try again and Copy details. */
export function ErrorCard({ report, onRetry, retryLabel = 'Try again', className }: { report: ErrorReport; onRetry?: () => void; retryLabel?: string; className?: string }) {
  return (
    <div className={cx('error-card surface', className)} role="alert">
      <Icon name="alert" size={18} className="error-card-icon" />
      <div className="error-card-text">
        <h3>{report.title}</h3>
        {report.message && <p>{report.message}</p>}
        <div className="error-card-actions">
          {onRetry && <button className="btn" onClick={onRetry}>{retryLabel}</button>}
          <CopyDetailsButton report={report} className="quiet" />
        </div>
      </div>
    </div>
  )
}

/** Nothing to show yet: a glyph, a title, one sentence, maybe an action. Centred in the page. */
export function EmptyState({ icon, title, message, action }: { icon: IconName; title: string; message?: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <div className="empty-icon"><Icon name={icon} size={26} /></div>
      <h3>{title}</h3>
      {message && <p>{message}</p>}
      {action}
    </div>
  )
}

export function Spinner({ label }: { label?: string }) {
  return <div className="spinner-wrap" role="status"><div className="spinner" />{label ? <span className="muted">{label}</span> : <span className="sr-only">Loading</span>}</div>
}

export function SkeletonRows() {
  return (
    <>{[0, 1].map(r => (
      <section className="row" key={r} aria-hidden="true">
        <div className="row-head"><div className="skeleton" style={{ width: 200, height: 22 }} /></div>
        <div className="row-scroller no-scrollbar">{Array.from({ length: 8 }, (_, i) => <div key={i} className="poster"><div className="poster-art skeleton" /><div className="skeleton skeleton-line" /><div className="skeleton skeleton-line short" /></div>)}</div>
      </section>
    ))}</>
  )
}
