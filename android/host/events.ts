// The event half of window.vela. Electron's preload forwards ipcRenderer messages; on Android the plugins call
// emit() when they have something to say (a deep link, a download moving on, a link event).
type Listener = (payload: never) => void

const listeners = new Map<string, Set<Listener>>()

export function on(channel: string, cb: Listener): () => void {
  let set = listeners.get(channel)
  if (!set) listeners.set(channel, (set = new Set()))
  set.add(cb)
  return () => { set.delete(cb) }
}

export function emit(channel: string, payload: unknown): void {
  for (const cb of listeners.get(channel) ?? []) {
    try { (cb as (p: unknown) => void)(payload) } catch (e) { console.error(`[vela] ${channel} listener failed`, e) }
  }
}
