// Replaces desktop/src/main/device.ts on Android (build/nodeShims.ts: a file here stands in for the desktop file at
// the same path). Same exports, same `X-Vela-Device` format, so the tunnel (tunnel/src/device.rs) and its admin page
// read an Android phone exactly as they read a PC or an iPhone (ios/…/Services/DeviceInfo.swift).
//
// What this phone tells a Vela Tunnel about itself, so the tunnel's owner can see how a password is being used: on
// which devices, and whether it is being passed around. It is sent only to a tunnel (never to Torrentio or
// Real-Debrid), as one header on every call made through it, and the Settings page says so.
//
// Collected: a random ID made once per install, the phone's name (Settings › About), make and model, Android version,
// Vela's version, chip, memory, storage size, screen, language and time zone. Not collected: MAC addresses, serial
// numbers, IMEI, phone number, accounts, files, or anything about what else is on the phone.
import { app } from '../shims/electron'
import { Buffer } from '../shims/buffer'
import { randomUUID } from '../shims/crypto'
import { existsSync, readFileSync, writeFileSync } from '../shims/fs'
import { join } from '../shims/path'
import { deviceInfoSync, nodeArch } from '../native/device'

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A random ID that stays with this install of Vela. It is kept in VelaSecure, which is left out of backups, so a new
 * phone (or a reinstall) is a new device to the tunnel, as on desktop after a reinstall that clears settings.
 */
function installId(): string {
  const file = join(app.getPath('userData'), 'device-id.txt')
  try {
    const saved = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
    if (ID_PATTERN.test(saved)) return saved
  } catch { /* make a new one */ }
  const id = randomUUID()
  try { writeFileSync(file, id) } catch { /* the ID then lasts only until Vela closes */ }
  return id
}

/** "Google Pixel 8", "samsung SM-S921B": make and model, as the desktop sends the PC's, without saying the make twice. */
function hardwareModel(manufacturer: string, model: string): string | null {
  const make = manufacturer.trim(), m = model.trim()
  if (!m) return make || null
  if (!make || make.toLowerCase() === 'unknown' || m.toLowerCase().startsWith(make.toLowerCase())) return m
  return `${make} ${m}`
}

/** The WebView's Chromium version, the Android counterpart of `extra.electron`. */
function webviewVersion(): string | undefined {
  return typeof navigator === 'undefined' ? undefined : /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1]
}

let cached: string | null = null

function build() {
  const info = deviceInfoSync()
  const { w, h, density } = info.screen
  return {
    id: installId(),
    name: info.deviceName,
    model: hardwareModel(info.manufacturer, info.model),
    platform: 'android',
    os: info.sdk ? `Android ${info.release} (API ${info.sdk})` : 'Android',
    app: app.getVersion(),
    cpu: info.cpu.trim() || undefined,
    cores: info.cores,
    ram: info.totalMemBytes,
    ...(info.diskBytes ? { disk: info.diskBytes } : {}),
    ...(w && h ? { screen: `${w}x${h}@${Math.round(density * 10_000) / 10_000}` } : {}),
    lang: app.getLocale(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    extra: { arch: nodeArch(info.abi), abi: info.abi, sdk: info.sdk, webview: webviewVersion() },
  }
}

/** The `X-Vela-Device` header value: the details above as base64url JSON. Made once per run. */
export function deviceHeader(): string {
  if (!cached) cached = Buffer.from(JSON.stringify(build())).toString('base64url')
  return cached
}

/** The same details as text, for the Settings page to show the owner exactly what is sent. */
export function deviceSummary(): Record<string, unknown> {
  return JSON.parse(Buffer.from(deviceHeader(), 'base64url').toString('utf8')) as Record<string, unknown>
}
