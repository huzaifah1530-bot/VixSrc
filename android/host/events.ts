// The event half of window.vela. Electron's preload forwards ipcRenderer messages; on Android the plugins call
// emit() when they have something to say (a deep link, a download moving on, a link event).
type Listener = (payload: never) => void

const listeners = new Map<string, Set<Listener>>()
const watchers = new Map<string, Set<() => void>>()

export function on(channel: string, cb: Listener): () => void {
  let set = listeners.get(channel)
  if (!set) listeners.set(channel, (set = new Set()))
  set.add(cb)
  for (const w of watchers.get(channel) ?? []) {
    try { w() } catch (e) { console.error(`[vela] ${channel} watcher failed`, e) }
  }
  return () => { set.delete(cb) }
}

export function emit(channel: string, payload: unknown): void {
  for (const cb of listeners.get(channel) ?? []) {
    try { (cb as (p: unknown) => void)(payload) } catch (e) { console.error(`[vela] ${channel} listener failed`, e) }
  }
}

/** How many listeners a channel has, so a host can hold an event until the page is listening (desktop holds a
 *  launch link until the page has loaded). */
export function listenerCount(channel: string): number {
  return listeners.get(channel)?.size ?? 0
}

/** Calls `cb` every time a listener is added to `channel`, after it's been added. */
export function whenListening(channel: string, cb: () => void): void {
  let set = watchers.get(channel)
  if (!set) watchers.set(channel, (set = new Set()))
  set.add(cb)
}
