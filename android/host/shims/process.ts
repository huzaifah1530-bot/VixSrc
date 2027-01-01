// Node's `process` and `setImmediate` for desktop/src/main on Android. build/nodeShims.ts imports them into a desktop
// module that mentions them (never onto window). `process.platform` is 'android', as Node reports on Android, so the
// desktop's `win32` / `darwin` branches fall through to their "other system" answers.
import { nodeArch } from '../native/device'

type Listener = (...args: unknown[]) => void

const origin = typeof performance !== 'undefined' ? performance.now() : 0

function hrtime(previous?: [number, number]): [number, number] {
  const ns = BigInt(Math.round((performance.now() - origin) * 1e6))
  const s = Number(ns / 1_000_000_000n), n = Number(ns % 1_000_000_000n)
  if (!previous) return [s, n]
  let ds = s - previous[0], dn = n - previous[1]
  if (dn < 0) { ds -= 1; dn += 1e9 }
  return [ds, dn]
}
hrtime.bigint = () => BigInt(Math.round((performance.now() - origin) * 1e6))

export const process = {
  platform: 'android' as string,
  get arch() { return nodeArch() },
  env: {} as Record<string, string | undefined>,
  argv: [] as string[],
  execArgv: [] as string[],
  pid: 0,
  ppid: 0,
  title: 'vela',
  version: '',
  /** No Node, no Electron: code that reads `process.versions.electron` gets undefined. */
  versions: {} as Record<string, string | undefined>,
  cwd: () => '/',
  nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) => { queueMicrotask(() => fn(...args)) },
  hrtime,
  uptime: () => (performance.now() - origin) / 1000,
  memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
  emitWarning: (warning: unknown) => { console.warn(warning) },
  // The app's lifetime belongs to Android: listeners are accepted and never called, and exit is refused.
  on(_event: string, _fn: Listener) { return process },
  once(_event: string, _fn: Listener) { return process },
  off(_event: string, _fn: Listener) { return process },
  removeListener(_event: string, _fn: Listener) { return process },
  emit(_event: string, ..._args: unknown[]) { return false },
  exit(code?: number): never { throw new Error(`process.exit(${code ?? 0}) is not available on Android`) },
}

// setImmediate: a macrotask without setTimeout's 4 ms clamp, so code that yields between chunks of work
// (subtitles/align.ts) isn't slowed down.
const tasks = new Map<number, () => void>()
let nextId = 1
let channel: MessageChannel | null = null
function port(): MessagePort {
  if (!channel) {
    channel = new MessageChannel()
    channel.port1.onmessage = (e: MessageEvent<number>) => {
      const task = tasks.get(e.data)
      tasks.delete(e.data)
      task?.()
    }
  }
  return channel.port2
}

export interface Immediate { readonly id: number; ref(): Immediate; unref(): Immediate; hasRef(): boolean }

export function setImmediate<A extends unknown[]>(fn: (...args: A) => void, ...args: A): Immediate {
  const id = nextId++
  tasks.set(id, () => fn(...args))
  port().postMessage(id)
  const handle: Immediate = { id, ref: () => handle, unref: () => handle, hasRef: () => true }
  return handle
}

export function clearImmediate(handle: Immediate | undefined | null) {
  if (handle) tasks.delete(handle.id)
}

export default process
