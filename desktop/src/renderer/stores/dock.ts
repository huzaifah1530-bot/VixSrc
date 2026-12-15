// Where the player can sit inside the page. A details page registers the
// title it shows (`key`) and the element reserved for the picture (`el`);
// while the player is playing that title it lays itself over `el`, like the
// inline player on iOS. Any other page has no target, so playback opens
// full window as before.
import { create } from 'zustand'

interface DockState {
  /** `showKey` of the title the mounted details page is about. */
  key: string | null
  el: HTMLElement | null
  setTarget: (key: string | null) => void
  setEl: (el: HTMLElement | null) => void
}

export const useDock = create<DockState>(set => ({
  key: null,
  el: null,
  setTarget: key => set({ key }),
  setEl: el => set({ el })
}))
