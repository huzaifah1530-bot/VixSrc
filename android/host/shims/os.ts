// `node:os` for desktop/src/main on Android, from the phone's details read at boot (native/device.ts). Where Node
// would ask the kernel and Android gives an app nothing useful (free memory, load, network interfaces) the answer is
// an honest "unknown" (0, [], {}), never a made-up number.
import { deviceInfoSync, nodeArch } from '../native/device'
import { ROOT } from './fs'

const started = typeof performance !== 'undefined' ? performance.now() : 0

export const EOL = '\n'
export const devNull = '/dev/null'

/** What the owner named the phone in Settings (Node would say "localhost" on Android). */
export function hostname(): string { return deviceInfoSync().deviceName }
export function platform(): string { return 'android' }
export function type(): string { return 'Linux' }
export function arch(): string { return nodeArch() }
export function machine(): string {
  const a = nodeArch()
  return a === 'arm64' ? 'aarch64' : a === 'x64' ? 'x86_64' : a === 'ia32' ? 'i686' : a === 'arm' ? 'armv7l' : a
}
/** The Android version ("15"). Node gives the kernel's; Android doesn't let an app read a useful one. */
export function release(): string { return deviceInfoSync().release }
export function version(): string { const i = deviceInfoSync(); return i.release ? `Android ${i.release}` : 'Android' }
export function totalmem(): number { return deviceInfoSync().totalMemBytes }
/** Unknown here (0). */
export function freemem(): number { return 0 }
export function availableParallelism(): number { return Math.max(1, deviceInfoSync().cores) }
export function cpus(): { model: string; speed: number; times: { user: number; nice: number; sys: number; idle: number; irq: number } }[] {
  const i = deviceInfoSync()
  return Array.from({ length: Math.max(1, i.cores) }, () => ({ model: i.cpu, speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }))
}
export function tmpdir(): string { return `${ROOT}/temp` }
export function homedir(): string { return ROOT }
/** Seconds since the app started (the system's uptime isn't readable). */
export function uptime(): number { return Math.round(((typeof performance !== 'undefined' ? performance.now() : 0) - started) / 1000) }
export function loadavg(): number[] { return [0, 0, 0] }
export function endianness(): 'LE' { return 'LE' }
/** The computer link reads interfaces to show its address; on Android it has its own plugin, so this is empty. */
export function networkInterfaces(): Record<string, never[]> { return {} }
export function userInfo() { return { uid: -1, gid: -1, username: 'vela', homedir: ROOT, shell: null } }
export const constants = { signals: {}, errno: {}, priority: {} }

export default {
  EOL, devNull, hostname, platform, type, arch, machine, release, version, totalmem, freemem, availableParallelism, cpus,
  tmpdir, homedir, uptime, loadavg, endianness, networkInterfaces, userInfo, constants,
}
