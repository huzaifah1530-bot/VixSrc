// The picture on a details page: playing a title here shows the player right
// at the top of the page (like the inline player on iOS), with the episodes
// and details below. The player is one element laid over this slot, so it
// keeps playing as the page scrolls, goes full screen, or shrinks to the
// corner when you leave.
import { useCallback, useEffect } from 'react'
import type { MediaItem } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { cx } from '@/lib/format'
import { useDock } from '@/stores/dock'
import { usePlayer } from '@/stores/player'

export function PlayerSlot({ item }: { item: MediaItem }) {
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
    <div ref={setEl} className={cx('player-slot', active && 'is-active')} aria-hidden={!active}>
      <div className="player-slot-inner"><div className="player-slot-frame" /></div>
    </div>
  )
}

/** Brings the page's picture into view when something starts playing. */
export const revealPlayer = () => document.querySelector('.content')?.scrollTo({ top: 0, behavior: 'smooth' })
