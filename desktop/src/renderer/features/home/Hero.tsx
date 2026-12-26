import { useEffect, useState } from 'react'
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

/**
 * The featured titles, full width under the toolbar. Each stays 10 seconds: the active dot fills as the time
 * runs, and the next title comes in when it's full. Pointing at the text, buttons or dots, or focusing them, holds
 * the current title. With animations off, nothing advances on its own.
 */
export function Hero({ items }: { items: MediaItem[] }) {
  const [index, setIndex] = useState(0)
  const [held, setHeld] = useState(false)
  const playerOpen = usePlayer(s => s.open)
  const push = useNav(s => s.push)
  const count = Math.max(items.length, 1)
  const current = index % count
  const item = items[current]
  const favorite = useIsFavorite(item)
  const toggle = useLibrary(s => s.toggleFavorite)
  const logo = useTitleLogo(item)
  // The banner's own picture (already loading) tints the page.
  useAmbientImage(item?.backdropPath ? imageUrl(item.backdropPath, 'w1280') : null)
  // Logos for every featured title up front, so each slide comes in with its own.
  useEffect(() => { items.forEach(i => void titleLogo(i)) }, [items])
  const advance = () => setIndex(i => {
    const next = (i + 1) % count
    const after = items[(next + 1) % count]
    if (after) { const pre = new Image(); pre.src = imageUrl(after.backdropPath, 'w1280') }
    return next
  })
  if (!item) return <div className="hero skeleton" aria-hidden="true" />
  const paused = held || playerOpen
  return (
    <section className={cx('hero', paused && 'is-paused')} aria-label="Featured"
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setHeld(false) }}>
      {items.map((it, i) => (
        <img key={it.type + it.tmdbId} className={cx('hero-bg', i === current && 'is-active')} src={Math.abs(i - current) <= 1 || (current === count - 1 && i === 0) ? imageUrl(it.backdropPath, 'w1280') : undefined} alt="" draggable={false} />
      ))}
      <div className="hero-scrim" />
      <div className="hero-content" key={item.type + item.tmdbId} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
        <div className="meta-line">
          <span>{item.type === 'movie' ? 'Movie' : 'TV'}</span>
          {item.year && <span>{item.year}</span>}
          {item.rating ? <span className="meta-rating"><Icon name="star" size={11} fill stroke={0} />{item.rating.toFixed(1)}</span> : null}
        </div>
        <h2 className={cx('hero-title', logo && 'has-logo')}>
          {logo ? <img className="title-logo" src={logo} alt={item.title} draggable={false} /> : item.title}
        </h2>
        <p className="hero-desc clamp-3">{item.description}</p>
        <div className="hero-actions">
          <button className="btn btn-primary large" onClick={() => quickPlay(item)}><Icon name="play" size={14} fill stroke={0} />Play</button>
          <button className="btn large on-art" onClick={() => push({ name: 'details', item })}>Details</button>
          <button className="btn btn-icon large on-art" aria-label={favorite ? 'Remove from favourites' : 'Add to favourites'} title={favorite ? 'Remove from favourites' : 'Add to favourites'}
            onClick={() => toast(toggle(item) ? 'Added to favourites' : 'Removed from favourites')}>
            <Icon name="heart" size={16} fill={favorite} />
          </button>
        </div>
      </div>
      {items.length > 1 && (
        <div className="hero-dots" role="tablist" aria-label="Featured titles" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
          {items.map((it, i) => (
            <button key={it.tmdbId + it.type} role="tab" aria-selected={i === current} aria-label={it.title} className={cx('dot', i === current && 'is-active')} onClick={() => setIndex(i)}>
              {i === current && <span className="dot-fill" onAnimationEnd={advance} />}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
