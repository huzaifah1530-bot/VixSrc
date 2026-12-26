// The picture on a details page, always there (like the inline player on
// iOS): the title's artwork with its name, what Play starts and the Play
// button until something plays, then the player itself, laid over this slot.
// The player is one element, so it keeps playing as the page scrolls, goes
// full screen, or shrinks to the corner when you leave.
import { useCallback, useEffect, type ReactNode } from 'react'
import type { MediaItem, WatchProgress } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { Icon } from '@/components/Icon'
import { useDock } from '@/stores/dock'
import { usePlayer } from '@/stores/player'
import { scrollBehavior } from '@/lib/motion'
import { cx, timeLeftText } from '@/lib/format'
import { useAmbientImage, useTitleLogo } from '@/lib/artwork'

export function PlayerSlot({ item, image, meta, label, detail, progress, disabled, onPlay }: {
  item: MediaItem
  /** Artwork shown until something plays. */
  image: string | null
  /** The line above the title: "Movie · 2008 · ★ 8.5". */
  meta?: ReactNode
  /** "Play" or "Resume". */
  label: string
  /** What Play starts, when it isn't the beginning: "S2 · E4 · Young Blood". */
  detail?: string
  /** How far into it you are, if you've started. */
  progress?: WatchProgress
  disabled?: boolean
  onPlay: () => void
}) {
  const key = showKey(item)
  const active = usePlayer(s => s.open && !!s.item && showKey(s.item) === key)
  const setEl = useCallback((el: HTMLElement | null) => useDock.getState().setEl(el), [])
  useEffect(() => {
    useDock.getState().setTarget(key)
    return () => {
      useDock.getState().setTarget(null)
      useDock.getState().setEl(null)
      // Leaving the page keeps the video going in the corner.
      usePlayer.getState().undockToMini()
    }
  }, [key])
  // The picture tints the page around it; the title is drawn as its logo where it has a readable one.
  useAmbientImage(image)
  const logo = useTitleLogo(item)
  const fraction = progress && progress.duration > 0 ? Math.min(1, progress.position / progress.duration) : 0
  return (
    <div ref={setEl} className="player-slot is-active">
      <div className="player-slot-inner">
        <div className="player-slot-frame">
          {image && <img className="slot-art" src={image} alt="" draggable={false} />}
          <div className="slot-shade" />
          {!active && (
            <>
              {/* The whole picture plays, like a paused video would. */}
              <button className="slot-cover" tabIndex={-1} aria-hidden="true" disabled={disabled} onClick={onPlay} />
              <div className="slot-info">
                {meta && <div className="meta-line">{meta}</div>}
                <h2 className={cx('slot-title', logo ? 'has-logo' : 'clamp-2')}>{logo ? <img className="title-logo" src={logo} alt={item.title} draggable={false} /> : item.title}</h2>
                {detail && <div className="slot-detail clamp-1">{detail}</div>}
                <div className="slot-actions">
                  <button className="btn btn-primary large" disabled={disabled} onClick={onPlay}>
                    <Icon name="play" size={14} fill stroke={0} />{label}
                  </button>
                  {fraction > 0 && (
                    <div className="slot-progress" aria-label={`${Math.round(fraction * 100)}% watched`}>
                      <div className="slot-progress-bar"><div style={{ width: `${fraction * 100}%` }} /></div>
                      <span>{timeLeftText(progress!.duration - progress!.position)}</span>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** Brings the page's picture into view when something starts playing. */
export const revealPlayer = () => document.querySelector('.content')?.scrollTo({ top: 0, behavior: scrollBehavior() })
