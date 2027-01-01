// The phone's details, read once at boot from VelaHttp.deviceInfo() (VelaHttpPlugin.kt), so code that Node answers
// synchronously (`os.totalmem()`, `os.hostname()`, `fs.statfsSync()`) and the tunnel's device header
// (host/replace/device.ts) can read them without waiting. web/boot.ts awaits `loadDeviceInfo()` before the app starts.
import { Capacitor } from '@capacitor/core'
import { VelaHttp } from './http'

export interface NativeDeviceInfo {
  /** Build.MODEL, e.g. "Pixel 8". */
  model: string
  /** Build.MANUFACTURER, e.g. "Google". */
  manufacturer: string
  /** The Android version, e.g. "15". */
  release: string
  /** The API level, e.g. 35. */
  sdk: number
  /** The preferred ABI, e.g. "arm64-v8a". */
  abi: string
  /** The chip (Build.SOC_MODEL on Android 12 and newer, else Build.HARDWARE). */
  cpu: string
  cores: number
  totalMemBytes: number
  /** Size and free space of the app's data partition. */
  diskBytes: number
  diskFreeBytes: number
  /** The whole display in physical pixels, and its density (dp scale). */
  screen: { w: number; h: number; density: number }
  /** What the owner named the phone in Settings (Settings.Global.DEVICE_NAME), else the model. */
  deviceName: string
}

let info: NativeDeviceInfo | null = null

/** What the browser can tell, for the screenshot harness and the Node tests, or if the plugin fails. */
function fromBrowser(): NativeDeviceInfo {
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number })
  const scr = typeof screen === 'undefined' ? undefined : screen
  const density = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1
  return {
    model: 'Unknown',
    manufacturer: 'Unknown',
    release: '',
    sdk: 0,
    abi: '',
    cpu: '',
    cores: nav?.hardwareConcurrency ?? 1,
    totalMemBytes: nav?.deviceMemory ? nav.deviceMemory * 2 ** 30 : 0,
    diskBytes: 0,
    diskFreeBytes: 0,
    screen: { w: Math.round((scr?.width ?? 0) * density), h: Math.round((scr?.height ?? 0) * density), density },
    deviceName: 'Android device',
  }
}

/** Reads the details from the plugin. Safe to call more than once; the first answer is kept. */
export async function loadDeviceInfo(): Promise<NativeDeviceInfo> {
  if (info) return info
  if (Capacitor.getPlatform() === 'android') {
    try { info = await VelaHttp.deviceInfo() } catch (e) { console.error('VelaHttp.deviceInfo failed', e) }
  }
  info ??= fromBrowser()
  return info
}

/** The details read at boot (or the browser's guesses if `loadDeviceInfo` hasn't finished). */
export function deviceInfoSync(): NativeDeviceInfo {
  return info ?? fromBrowser()
}

/** Node's `process.arch` for the phone's ABI. */
export function nodeArch(abi = deviceInfoSync().abi): string {
  if (abi.startsWith('arm64')) return 'arm64'
  if (abi.startsWith('armeabi')) return 'arm'
  if (abi === 'x86_64') return 'x64'
  if (abi === 'x86') return 'ia32'
  return abi || 'arm64'
}
