// The VelaSubs plugin (native/app/src/main/java/com/vela/app/subtitles/VelaSubsPlugin.kt): subtitle tracks served from
// the local media server at `http://127.0.0.1:<port>/<secret>/sub/<id>.vtt`. host/replace/media/remux.ts is its only
// user. Tests put a fake in its place with `useVelaSubs`.
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'

/** The server wants a track's text: `query` is the request's query as sent (`at=…&ahead=…&behind=…[&paused=1]`). */
export interface SubRequest { request: string; id: string; query: string }

export interface VelaSubsPlugin {
  open(): Promise<{ id: string; url: string }>
  /** `text` answers 200; `missing` 404; neither 502. */
  answer(o: { request: string; text?: string; missing?: boolean }): Promise<void>
  /** The track's text won't change: the server stops asking for it. */
  put(o: { id: string; text: string }): Promise<void>
  drop(o: { ids: string[] }): Promise<void>
  clear(): Promise<void>
  addListener(event: 'subRequest', fn: (r: SubRequest) => void): Promise<PluginListenerHandle>
}

let plugin: VelaSubsPlugin | null = null

export function velaSubs(): VelaSubsPlugin {
  return (plugin ??= registerPlugin<VelaSubsPlugin>('VelaSubs'))
}

/** Tests: a stand-in for the native plugin. */
export function useVelaSubs(p: VelaSubsPlugin): void {
  plugin = p
}
