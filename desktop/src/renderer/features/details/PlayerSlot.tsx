// The picture on a details page, always there (like the inline player on
// iOS): the title's artwork with a Play button until something plays, then
// the player itself, laid over this slot. The player is one element, so it
// keeps playing as the page scrolls, goes full screen, or shrinks to the
// corner when you leave.
import { useCallback, useEffect } from 'react'
import type { MediaItem } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { Icon } from '@/components/Icon'
import { useDock } from '@/stores/dock'
import { usePlayer } from '@/stores/player'

export function PlayerSlot({ item, image, label, disabled, onPlay }: {
  item: MediaItem
  /** Artwork shown until something plays. */
  image: string | null
  /** "Play", "Resume", "Resume S2 · E3". */
  label: string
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

  return (
    <div ref={setEl} className="player-slot is-active">
      <div className="player-slot-inner">
        <div className="player-slot-frame">
          {image && <img className="slot-art" src={image} alt="" draggable={false} />}
          <div className="slot-shade" />
          {!active && (
            <button className="slot-play" aria-label={label} disabled={disabled} onClick={onPlay}>
              <span className="slot-play-disc"><Icon name="play" size={26} fill stroke={0} /></span>
              <span className="slot-play-label">{label}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** Brings the page's picture into view when something starts playing. */
export const revealPlayer = () => document.querySelector('.content')?.scrollTo({ top: 0, behavior: 'smooth' })
