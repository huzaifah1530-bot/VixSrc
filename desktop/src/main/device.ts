// What this PC tells a Vela Tunnel about itself, so the tunnel's owner can see how a password is being used: on
// which devices, and whether it is being passed around. It is sent only to a tunnel (never to Torrentio or
// Real-Debrid), as one header on every call made through it, and the Settings page says so.
//
// Collected: a random ID made once per install, the computer's name, make and model, system and version, Vela's
// version, processor, memory, storage size, screen, language and time zone. Not collected: MAC addresses,
// serial numbers, user names, files, or anything about what else is on the PC.
import { app, screen } from 'electron'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statfsSync, writeFileSync } from 'node:fs'
import { cpus, hostname, release, totalmem, version as osVersion } from 'node:os'
import { join } from 'node:path'

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A random ID that stays with this install of Vela (it is a new one after a reinstall that clears settings). */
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

/** The computer's make and model, where the system says (a few milliseconds, once). */
function hardwareModel(): string | null {
  try {
    if (process.platform === 'win32') {
      const read = (name: string) => /REG_SZ\s+(.+)/.exec(execFileSync('reg', ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', '/v', name], { encoding: 'utf8', timeout: 3000, windowsHide: true }))?.[1]?.trim()
      return [read('SystemManufacturer'), read('SystemProductName')].filter(Boolean).join(' ') || null
    }
    if (process.platform === 'darwin') return execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8', timeout: 3000 }).trim() || null
    return readFileSync('/sys/devices/virtual/dmi/id/product_name', 'utf8').trim() || null
  } catch { return null }
}

const PLATFORMS: Record<string, string> = { win32: 'windows', darwin: 'macos', linux: 'linux' }
let cached: string | null = null

function build() {
  const display = (() => { try { return screen.getPrimaryDisplay() } catch { return null } })()
  const cpu = cpus()
  let disk: number | undefined
  try { const s = statfsSync(app.getPath('userData')); disk = Number(s.blocks) * Number(s.bsize) } catch { /* unknown */ }
  return {
    id: installId(),
    name: hostname(),
    model: hardwareModel(),
    platform: PLATFORMS[process.platform] ?? process.platform,
    os: `${osVersion()} (${release()})`,
    app: app.getVersion(),
    cpu: cpu[0]?.model?.trim(),
    cores: cpu.length,
    ram: totalmem(),
    ...(disk ? { disk } : {}),
    ...(display ? { screen: `${Math.round(display.size.width * display.scaleFactor)}x${Math.round(display.size.height * display.scaleFactor)}@${display.scaleFactor}` } : {}),
    lang: app.getLocale(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    extra: { arch: process.arch, displays: screen.getAllDisplays().length, electron: process.versions.electron }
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
