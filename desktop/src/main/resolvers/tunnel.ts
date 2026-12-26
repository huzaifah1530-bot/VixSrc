// Vela Tunnel: instead of a Real-Debrid key, Vela can use a tunnel running on a laptop at home (see
// PLAN-vela-tunnel.md). It speaks Torrentio's and Real-Debrid's own calls, so the rest of main makes the same
// requests as always. Only the address changes, and the tunnel's password goes where the key went.
// The address and password are stored with safeStorage and never sent to the renderer.
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DebridStatus } from '@shared/types'
import { tunnelOrigin } from '@shared/tunnel'
import { DESKTOP_UA } from '../http'
import { deviceHeader } from '../device'

export interface TunnelConfig { address: string; password: string }

const filePath = () => join(app.getPath('userData'), 'tunnel.bin')
let saved: TunnelConfig | null | undefined // undefined = not read yet

export function tunnelConfig(): TunnelConfig | null {
  if (saved !== undefined) return saved
  try {
    if (safeStorage.isEncryptionAvailable() && existsSync(filePath())) {
      const v = JSON.parse(safeStorage.decryptString(readFileSync(filePath()))) as Partial<TunnelConfig>
      const address = typeof v.address === 'string' ? tunnelOrigin(v.address) : null
      saved = address && typeof v.password === 'string' && v.password ? { address, password: v.password } : null
    } else saved = null
  } catch { saved = null }
  return saved
}

/** What the tunnel says about the password in `hello`. */
interface Hello {
  nickname?: string
  capMbps?: number | null
  allowDownloads?: boolean
  /** The tunnel hands out download links (0.3.0 and later). */
  offlineDownloads?: boolean
  realDebrid?: { connected?: boolean; username?: string; premium?: boolean; expiration?: string | null; error?: string }
}

/** The tunnel's own errors are `{ error: { code, message } }`. Its answer is checked again afterwards: the password may have been turned off. */
export async function tunnelErrorMessage(res: Response): Promise<string> {
  cached = null
  const body = await res.json().catch(() => null) as { error?: { message?: unknown } } | null
  const message = body?.error?.message
  return typeof message === 'string' ? message : `The tunnel returned HTTP ${res.status}.`
}

async function fetchHello(cfg: TunnelConfig): Promise<Hello> {
  let res: Response
  try {
    res = await fetch(`${cfg.address}/v1/hello`, {
      headers: { Authorization: `Bearer ${cfg.password}`, 'User-Agent': DESKTOP_UA, 'X-Vela-Device': deviceHeader() }, signal: AbortSignal.timeout(15_000)
    })
  } catch {
    throw new Error(`Couldn’t reach the tunnel at ${cfg.address}. Is the laptop on, and is port 8000 forwarded to it?${cfg.address.startsWith('https:') ? ' If HTTPS isn’t set up on the tunnel yet, type http:// in front of the address.' : ''}`)
  }
  if (!res.ok) throw new Error(await tunnelErrorMessage(res))
  const hello = await res.json().catch(() => null) as (Hello & { app?: string }) | null
  if (!hello || hello.app !== 'vela-tunnel') throw new Error('That address answered, but it isn’t a Vela Tunnel.')
  return hello
}

let cached: { at: number; cfg: TunnelConfig; hello: Hello } | null = null

/** The tunnel's answer for the saved password, reused for 30 seconds. */
export async function tunnelHello(force = false): Promise<Hello> {
  const cfg = tunnelConfig()
  if (!cfg) throw new Error('No tunnel is set up.')
  if (!force && cached && cached.cfg === cfg && Date.now() - cached.at < 30_000) return cached.hello
  const hello = await fetchHello(cfg)
  cached = { at: Date.now(), cfg, hello }
  return hello
}

export function statusOf(cfg: TunnelConfig, hello: Hello): DebridStatus {
  const rd = hello.realDebrid
  return {
    connected: true, via: 'tunnel',
    username: rd?.username, premium: rd?.premium, expiration: rd?.expiration ?? null,
    ...(rd?.connected === false ? { error: 'The tunnel has no Real-Debrid key yet. Add it in the tunnel app.' } : rd?.error ? { error: rd.error } : {}),
    tunnel: { address: cfg.address, nickname: hello.nickname, capMbps: hello.capMbps ?? null, allowDownloads: hello.allowDownloads === true, offlineDownloads: hello.offlineDownloads === true }
  }
}

/** Status for the saved tunnel; a tunnel that can't be reached is still "connected", with the reason. */
export async function tunnelStatus(): Promise<DebridStatus> {
  const cfg = tunnelConfig()
  if (!cfg) return { connected: false }
  try { return statusOf(cfg, await tunnelHello()) } catch (err) {
    return { connected: true, via: 'tunnel', error: (err as Error).message, tunnel: { address: cfg.address } }
  }
}

/** Checks the address and password with the tunnel, then keeps them. */
export async function saveTunnel(rawAddress: unknown, rawPassword: unknown): Promise<DebridStatus> {
  const address = typeof rawAddress === 'string' ? tunnelOrigin(rawAddress) : null
  const password = typeof rawPassword === 'string' ? rawPassword.trim() : ''
  if (!address) throw new Error('That doesn’t look like an address. Try something like home.duckdns.org.')
  if (!password || password.length > 200) throw new Error('Enter the password for this tunnel.')
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this PC.')
  const cfg = { address, password }
  const hello = await fetchHello(cfg)
  writeFileSync(filePath(), safeStorage.encryptString(JSON.stringify(cfg)))
  saved = cfg
  cached = { at: Date.now(), cfg, hello }
  return statusOf(cfg, hello)
}

export function clearTunnel(): void {
  saved = null
  cached = null
  if (existsSync(filePath())) unlinkSync(filePath())
}
