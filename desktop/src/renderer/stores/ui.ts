import { create } from 'zustand'
import type { MediaItem } from '@shared/types'
import type { ErrorReport } from '@/lib/errorReport'

export type Route =
  | { name: 'home' }
  | { name: 'anime' }
  | { name: 'favorites' }
  | { name: 'downloads' }
  /** A downloaded title's page (`key`: `movie:603`, `tv:1399`). */
  | { name: 'offline-details'; key: string; title: string }
  | { name: 'details'; item: MediaItem }
  | { name: 'anime-details'; item: MediaItem }

interface NavState {
  stack: Route[]
  index: number
  route: Route
  push: (r: Route) => void
  root: (r: Route) => void
  back: () => void
  forward: () => void
}

export const useNav = create<NavState>((set, get) => ({
  stack: [{ name: 'home' }],
  index: 0,
  route: { name: 'home' },
  push: r => {
    const { stack, index } = get()
    const next = [...stack.slice(0, index + 1), r]
    set({ stack: next, index: next.length - 1, route: r })
  },
  root: r => set({ stack: [r], index: 0, route: r }),
  back: () => { const { stack, index } = get(); if (index > 0) set({ index: index - 1, route: stack[index - 1] }) },
  forward: () => { const { stack, index } = get(); if (index < stack.length - 1) set({ index: index + 1, route: stack[index + 1] }) }
}))

/** The toolbar search field; each section reads the query it cares about. */
interface SearchState { query: string; focusToken: number; setQuery: (q: string) => void; focus: () => void }
export const useSearch = create<SearchState>(set => ({
  query: '',
  focusToken: 0,
  setQuery: query => set({ query }),
  focus: () => set(s => ({ focusToken: s.focusToken + 1 }))
}))

interface ToastState {
  message: string | null
  /** Set for an error: the toast then offers Copy details and stays up longer. */
  report: ErrorReport | null
  show: (m: string, ms?: number, report?: ErrorReport | null) => void
  hide: () => void
  /** Keeps the toast up while the pointer is over it. */
  hold: (on: boolean) => void
}
let toastTimer: ReturnType<typeof setTimeout> | undefined
let toastMs = 2200
export const useToast = create<ToastState>((set, get) => ({
  message: null,
  report: null,
  show: (message, ms, report = null) => {
    clearTimeout(toastTimer)
    toastMs = ms ?? (report ? 7000 : 2200)
    set({ message, report })
    toastTimer = setTimeout(() => set({ message: null }), toastMs)
  },
  hide: () => { clearTimeout(toastTimer); set({ message: null }) },
  hold: on => {
    clearTimeout(toastTimer)
    if (!on && get().message) toastTimer = setTimeout(() => set({ message: null }), 2500)
  }
}))
export const toast = (m: string, ms?: number) => useToast.getState().show(m, ms)
/** An error toast: the report's title on screen, Copy details beside it. */
export const toastError = (report: ErrorReport) => useToast.getState().show(report.title, undefined, report)

/** Bumped by Ctrl+R / the refresh button. */
export const useRefresh = create<{ token: number; bump: () => void }>(set => ({ token: 0, bump: () => set(s => ({ token: s.token + 1 })) }))
