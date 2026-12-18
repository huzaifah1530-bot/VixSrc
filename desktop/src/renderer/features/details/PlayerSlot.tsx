// The picture on a details page, always there (like the inline player on
// iOS): the title's artwork with where you are and a Play button until
// something plays, then the player itself, laid over this slot. The player is
// one element, so it keeps playing as the page scrolls, goes full screen, or
// shrinks to the corner when you leave.
import { useCallback, useEffect } from 'react'
import type { MediaItem, WatchProgress } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { Icon } from '@/components/Icon'
import { useDock } from '@/stores/dock'
import { usePlayer } from '@/stores/player'
import { scrollBehavior } from '@/lib/motion'

const left = (p: WatchProgress) => {
  const min = Math.max(1, Math.round((p.duration - p.position) / 60))
  return min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min left` : `${min} min left`
}

export function PlayerSlot({ item, image, label, detail, progress, disabled, onPlay }: {
  item: MediaItem
  /** Artwork shown until something plays. */
  image: string | null
  /** "Play" or "Resume". */
  label: string
  /** What Play starts: "S2 · E4 · Young Blood", "Movie · 2024". */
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
                {detail && <div className="slot-detail clamp-1">{detail}</div>}
                <div className="slot-actions">
                  <button className="slot-play" disabled={disabled} onClick={onPlay}>
                    <Icon name="play" size={15} fill stroke={0} />{label}
                  </button>
                  {fraction > 0 && (
                    <div className="slot-progress" aria-label={`${Math.round(fraction * 100)}% watched`}>
                      <div className="slot-progress-bar"><div style={{ width: `${fraction * 100}%` }} /></div>
                      <span>{left(progress!)}</span>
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
