// What the player has found of the title's recorded segments in the episode
// that's playing, and which default caption track matched, for the Show
// Settings window (it lives outside the player).
import { create } from 'zustand'

interface SegmentStatus {
  /** `showKey` of the playing title, or null. */
  key: string | null
  starts: Record<string, number>
  searching: string[]
  failed: string | null
  /** The track the title's default captions picked in this episode. */
  captionMatch: { label: string; confidence: number } | null
  /** Online skips found for the playing episode. */
  online: { kind: string; start: number; end: number }[]
}

export const useSegmentStatus = create<SegmentStatus>(() => ({ key: null, starts: {}, searching: [], failed: null, captionMatch: null, online: [] }))
