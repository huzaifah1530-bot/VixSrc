import { useEffect, useState, type KeyboardEvent } from 'react'
import type { MediaItem } from '@shared/types'
import { Icon } from '@/components/Icon'
import { imageUrl } from '@/lib/tmdb'
import { titleLogo, useAmbientImage, useTitleLogo } from '@/lib/artwork'
import { useIsFavorite, useLibrary } from '@/stores/library'
import { usePlayer } from '@/stores/player'
import { toast, useNav } from '@/stores/ui'
import { quickPlay } from '../details/actions'
import { cx } from '@/lib/format'

/** How many featured titles the banner cycles through. */
export const HERO_COUNT = 6

/** How long the old text takes to go before the next title's text comes in (motion.css, `.hero-content.is-leaving`). */
const TEXT_OUT_MS = 180

/**
 * The featured titles, full width under the toolbar. Each stays 10 seconds: the active dot fills as the time
 * runs, and the next title comes in when it's full. The arrows either side of the dots (or ← and → while the banner
 * has focus) step through the titles. Pointing at the text, buttons, arrows or dots, or focusing them, holds the
 * current title. With animations off, nothing advances on its own.
 *
 * A change of title: the new picture fades in over the old one (which stays until it's covered, so the banner never
 * dims between them), the old text goes, then the new text comes in a line at a time. Stepped with the arrows, the
 * text goes and comes the way it was stepped.
 */
export function Hero({ items }: { items: MediaItem[] }) {
  const [index, setIndex] = useState(0)
  /** The title whose picture was showing before this one: it stays under the new picture while that fades in. */
  const [previous, setPrevious] = useState<number | null>(null)
  /** The title whose text is on screen. It lags `index` while the old text goes. */
  const [textIndex, setTextIndex] = useState(0)
  /** Which way the last change went: 1 forward with the arrow, -1 back, 0 on its own or from a dot far away. */
  const [direction, setDirection] = useState<-1 | 0 | 1>(0)
  const [held, setHeld] = useState(false)
  const playerOpen = usePlayer(s => s.open)
  const push = useNav(s => s.push)
  const count = Math.max(items.length, 1)
  const current = index % count
  const item = items[current]
  const text = items[textIndex % count] ?? item
  const leaving = !!item && text !== item
  const favorite = useIsFavorite(text)
  const toggle = useLibrary(s => s.toggleFavorite)
  const logo = useTitleLogo(text)
  // The banner's own picture (already loading) tints the page.
  useAmbientImage(item?.backdropPath ? imageUrl(item.backdropPath, 'w1280') : null)
  // Logos for every featured title up front, so each slide comes in with its own.
  useEffect(() => { items.forEach(i => void titleLogo(i)) }, [items])
  // The old text goes first; the new text comes in once it has.
  useEffect(() => {
    if (textIndex % count === current) return
    const instant = document.body.classList.contains('no-motion') || document.body.classList.contains('ultra')
    const timer = window.setTimeout(() => setTextIndex(current), instant ? 0 : TEXT_OUT_MS)
    return () => window.clearTimeout(timer)
  }, [current, textIndex, count])

  /** Shows title `to`. The one after it starts loading, so stepping on finds it ready. */
  const show = (to: number, way: -1 | 0 | 1) => {
    const next = ((to % count) + count) % count
    if (next === current) return
    const after = items[(next + (way < 0 ? -1 : 1) + count) % count]
    if (after) { const pre = new Image(); pre.src = imageUrl(after.backdropPath, 'w1280') }
    setPrevious(current)
    setDirection(way)
    setIndex(next)
  }
  const step = (way: -1 | 1) => show(current + way, way)
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    if ((e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) return
    e.preventDefault()
    step(e.key === 'ArrowLeft' ? -1 : 1)
  }

  if (!item) return <div className="hero skeleton" aria-hidden="true" />
  const paused = held || playerOpen
  const near = (i: number) => {
    const d = Math.abs(i - current)
    return d <= 1 || d === count - 1 || i === previous
  }
  return (
    <section className={cx('hero', paused && 'is-paused')} aria-label="Featured" aria-roledescription="carousel" onKeyDown={onKeyDown}
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setHeld(false) }}>
      {/* The fade into the page is on the stack, not on each picture: on each picture, the one underneath showed
          through the new one's fading bottom and stayed there. */}
      <div className="hero-bgs">
        {items.map((it, i) => (
          <img key={it.type + it.tmdbId} className={cx('hero-bg', i === current && 'is-active', i === previous && i !== current && 'is-previous')}
            src={near(i) ? imageUrl(it.backdropPath, 'w1280') : undefined} alt="" draggable={false} />
        ))}
      </div>
      <div className="hero-scrim" />
      <div className={cx('hero-content', leaving && 'is-leaving', direction > 0 && 'is-forward', direction < 0 && 'is-back')}
        key={text.type + text.tmdbId} aria-hidden={leaving || undefined}
        onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
        <div className="meta-line">
          <span>{text.type === 'movie' ? 'Movie' : 'TV'}</span>
          {text.year && <span>{text.year}</span>}
          {text.rating ? <span className="meta-rating"><Icon name="star" size={11} fill stroke={0} />{text.rating.toFixed(1)}</span> : null}
        </div>
        <h2 className={cx('hero-title', logo && 'has-logo')}>
          {logo ? <img className="title-logo" src={logo} alt={text.title} draggable={false} /> : text.title}
        </h2>
        <p className="hero-desc clamp-3">{text.description}</p>
        <div className="hero-actions">
          <button className="btn btn-primary large" onClick={() => quickPlay(text)}><Icon name="play" size={14} fill stroke={0} />Play</button>
          <button className="btn large on-art" onClick={() => push({ name: 'details', item: text })}>Details</button>
          <button className="btn btn-icon large on-art" aria-label={favorite ? 'Remove from favourites' : 'Add to favourites'} title={favorite ? 'Remove from favourites' : 'Add to favourites'}
            onClick={() => toast(toggle(text) ? 'Added to favourites' : 'Removed from favourites')}>
            <Icon name="heart" size={16} fill={favorite} />
          </button>
        </div>
      </div>
      {items.length > 1 && (
        <div className="hero-nav" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
          <button className="hero-arrow" aria-label="Previous title" title="Previous" onClick={() => step(-1)}>
            <Icon name="chevronLeft" size={16} stroke={2.2} />
          </button>
          <div className="hero-dots" role="tablist" aria-label="Featured titles">
            {items.map((it, i) => (
              <button key={it.tmdbId + it.type} role="tab" aria-selected={i === current} aria-label={`${it.title}, ${i + 1} of ${items.length}`} className={cx('dot', i === current && 'is-active')}
                onClick={() => show(i, i === (current + 1) % count ? 1 : i === (current - 1 + count) % count ? -1 : 0)}>
                {i === current && <span className="dot-fill" onAnimationEnd={() => show(current + 1, 0)} />}
              </button>
            ))}
          </div>
          <button className="hero-arrow" aria-label="Next title" title="Next" onClick={() => step(1)}>
            <Icon name="chevronRight" size={16} stroke={2.2} />
          </button>
        </div>
      )}
    </section>
  )
}
