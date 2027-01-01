// npm run test:account: the Vela account on Android's stack, against a stand-in account server.
//
// The code under test is what the APK runs: android/host/account.ts over desktop/src/main/account.ts, loaded through
// Vite with the app's own config (so build/nodeShims.ts swaps in the electron and node:fs shims and nativeFetch).
// Capacitor is told it is on Android, with a stand-in native bridge in place of the Kotlin plugins:
//   VelaHttp    forwards each request to the stand-in server below (after checking it went to the real endpoint),
//               and answers deviceInfo with a phone called "Pixel 8".
//   VelaSecure  keeps files in a Map, as SecureStore.kt keeps them on disk.
// The stand-in server follows account/src/index.ts: the same routes, statuses, error codes and reply shapes.
//
// There is no desktop test for account.ts to copy; the cases are the Account pane's and cloudSync.ts's calls:
// register, login, status, rename, devices, backups and their conflicts, logout, revoke, delete, a 401 clearing the
// saved session, offline answers, and the session surviving a restart through the fs shim.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, type Plugin, type ViteDevServer } from 'vite'
import { nodeShimPaths } from '../build/nodeShims.ts'
const android = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const posix = (p: string) => p.replace(/\\/g, '/')
const configFile = resolve(android, 'vite.config.ts')
const accountModule = resolve(android, '../desktop/src/main/account.ts')
/** desktop/src/main/account.ts's `endpoint`. */
const ENDPOINT = 'https://vela-account.huzaifah1530.workers.dev/v1/'
const SESSION_FILE = 'userData/cloud-account.bin'
let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes++; return }
  failures++
  console.error(`FAIL ${name}${detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
const same = (name: string, a: unknown, b: unknown) => check(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b })
// ── The stand-in account server (account/src/index.ts) ─────────────────
const usernamePattern = /^[a-z][a-z0-9_]{2,23}$/
const pinPattern = /^(?:\d{4}|\d{6})$/
const SESSION_MS = 90 * 24 * 60 * 60 * 1000
const normalize = (v: unknown) => {
  if (typeof v !== 'string') return null
  const n = v.trim().toLowerCase()
  return usernamePattern.test(n) ? n : null
}
const acceptablePin = (v: unknown): v is string =>
  typeof v === 'string' && pinPattern.test(v) && !/^(\d)\1+$/.test(v) && !['1234', '4321', '123456', '654321'].includes(v)
interface Session { device_id: string; device_name: string; created_at: number; expires_at: number }
interface Account {
  username: string
  key: string
  pin: string
  recovery: string
  sessions: Map<string, Session>
  backups: Map<string, { revision: number; payload: Record<string, unknown> }>
}
const byName = new Map<string, Account>()
const byKey = new Map<string, Account>()
type Reply = [number, unknown]
const error = (code: string, status: number): Reply => [status, { error: { code } }]
function createSession(a: Account, deviceName: unknown) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = Date.now() + SESSION_MS
  const name = typeof deviceName === 'string' && deviceName.length <= 64 ? deviceName.trim() || 'Vela device' : 'Vela device'
  a.sessions.set(token, { device_id: randomUUID(), device_name: name, created_at: Date.now(), expires_at: expiresAt })
  return { token, expiresAt }
}
function handle(method: string, path: string, headers: IncomingMessage['headers'], input: Record<string, any> | null): Reply {
  if (!path.startsWith('/v1/')) return error('not_found', 404)
  const action = path.slice(4)
  if (!['register', 'login', 'recover', 'session', 'username', 'pin', 'devices', 'account'].includes(action) && !action.startsWith('backup/') && !action.startsWith('devices/')) return error('not_found', 404)
  const signIn = ['register', 'login', 'recover'].includes(action)
  if (signIn && method !== 'POST') return error('method_not_allowed', 405)
  if (signIn) {
    const name = normalize(input?.username)
    if (!name) return error('invalid_request', 400)
    if (action === 'register') {
      if (!acceptablePin(input?.pin)) return error('invalid_pin', 400)
      if (byName.has(name)) return error('username_taken', 409)
      const a: Account = { username: name, key: randomUUID(), pin: input!.pin, recovery: randomBytes(24).toString('base64url'), sessions: new Map(), backups: new Map() }
      byName.set(name, a); byKey.set(a.key, a)
      return [201, { ...createSession(a, input!.deviceName), recoveryCode: a.recovery, accountKey: a.key }]
    }
    const a = byName.get(name)
    if (action === 'login') {
      if (!a || typeof input?.pin !== 'string' || input.pin !== a.pin) return error('invalid_credentials', 401)
      return [200, { ...createSession(a, input.deviceName), accountKey: a.key }]
    }
    if (!a || input?.recoveryCode !== a.recovery || !acceptablePin(input?.pin)) return error('invalid_recovery', 401)
    a.pin = input.pin
    a.recovery = randomBytes(24).toString('base64url')
    return [200, { ...createSession(a, input.deviceName), recoveryCode: a.recovery, accountKey: a.key }]
  }
  const direct = headers['x-vela-account-key']
  const name = normalize(headers['x-vela-username'])
  if (!name && !direct) return error('invalid_request', 400)
  const a = typeof direct === 'string' && /^[0-9a-f-]{36}$/.test(direct) ? byKey.get(direct) : name ? byName.get(name) : undefined
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(String(headers.authorization ?? ''))?.[1]
  const session = a && token ? a.sessions.get(token) : undefined
  if (!a || !token || !session || session.expires_at <= Date.now()) return error('unauthorized', 401)
  if (action === 'session' && method === 'DELETE') { a.sessions.delete(token); return [200, { ok: true }] }
  if (action === 'session' && method === 'GET') return [200, { ok: true, username: a.username }]
  if (action === 'devices' && method === 'GET') {
    const list = [...a.sessions.entries()].sort((x, y) => y[1].created_at - x[1].created_at)
    return [200, { devices: list.map(([t, s]) => ({ ...s, current: t === token })) }]
  }
  if (action.startsWith('devices/') && method === 'DELETE') {
    const id = action.slice('devices/'.length)
    if (!/^[0-9a-f-]{36}$/.test(id)) return error('invalid_request', 400)
    const hit = [...a.sessions.entries()].find(([, s]) => s.device_id === id)
    if (hit) a.sessions.delete(hit[0])
    return [200, { ok: true, current: hit?.[0] === token }]
  }
  if (action === 'username' && method === 'POST') {
    const next = normalize(input?.next)
    if (!next) return error('invalid_request', 400)
    if (next === a.username) return [200, { username: next }]
    if (byName.has(next)) return error('username_taken', 409)
    byName.delete(a.username); a.username = next; byName.set(next, a)
    return [200, { username: next }]
  }
  if (action === 'account' && method === 'DELETE') {
    if (typeof input?.pin !== 'string' || input.pin !== a.pin) return error('invalid_credentials', 401)
    byName.delete(a.username); byKey.delete(a.key)
    return [200, { ok: true }]
  }
  if (action.startsWith('backup/')) {
    const slot = action.slice('backup/'.length)
    if (!['desktop', 'shared'].includes(slot)) return error('not_found', 404)
    const row = a.backups.get(slot)
    if (method === 'GET') return row ? [200, { revision: row.revision, payload: row.payload }] : error('not_found', 404)
    if (method === 'PUT') {
      if (!input || !Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0 || input.payload === null || typeof input.payload !== 'object' || Array.isArray(input.payload)) return error('invalid_request', 400)
      const revision = row?.revision ?? 0
      if (revision !== input.baseRevision) return [409, { error: { code: 'conflict' }, revision }]
      a.backups.set(slot, { revision: revision + 1, payload: input.payload })
      return [200, { revision: revision + 1 }]
    }
  }
  return error('not_found', 404)
}
const http = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', c => { raw += c })
  req.on('end', () => {
    let input: Record<string, any> | null = null
    try { const v = JSON.parse(raw); input = v && typeof v === 'object' && !Array.isArray(v) ? v : null } catch { input = null }
    const [status, body] = handle(req.method ?? 'GET', new URL(req.url ?? '/', 'http://x').pathname, req.headers, input)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  })
})
await new Promise<void>(ok => http.listen(0, '127.0.0.1', ok))
const port = (http.address() as AddressInfo).port
// ── The native side: VelaHttp and VelaSecure ───────────────────────────
interface NativeRequest { id: string; url: string; method: string; headers: [string, string][]; body?: string; bodyBase64?: string; redirect: string }
const sent: NativeRequest[] = []
const secure = new Map<string, string>()
let offline = false
const native: Record<string, Record<string, (o: any) => Promise<unknown>>> = {
  VelaHttp: {
    async request(req: NativeRequest) {
      sent.push(req)
      if (offline) throw Object.assign(new Error('Unable to resolve host "vela-account.huzaifah1530.workers.dev"'), { code: 'ENOTFOUND' })
      if (!req.url.startsWith(ENDPOINT)) throw Object.assign(new Error(`Unexpected host in ${req.url}`), { code: 'ENOTFOUND' })
      const res = await fetch(`http://127.0.0.1:${port}/v1/${req.url.slice(ENDPOINT.length)}`, {
        method: req.method,
        headers: req.headers,
        body: req.body ?? (req.bodyBase64 ? Buffer.from(req.bodyBase64, 'base64') : undefined),
      })
      return { status: res.status, statusText: res.statusText, headers: [...res.headers], url: req.url, redirected: false, bodyBase64: Buffer.from(await res.arrayBuffer()).toString('base64') }
    },
    async abort() {},
    async deviceInfo() {
      return {
        model: 'Pixel 8', manufacturer: 'Google', release: '15', sdk: 35, abi: 'arm64-v8a', cpu: 'Tensor G3', cores: 9,
        totalMemBytes: 8 * 2 ** 30, diskBytes: 128 * 2 ** 30, diskFreeBytes: 64 * 2 ** 30,
        screen: { w: 1080, h: 2400, density: 2.625 }, deviceName: 'Pixel 8',
      }
    },
  },
  VelaSecure: {
    async readAll() { return { files: Object.fromEntries(secure) } },
    async write({ path, base64 }: { path: string; base64: string }) { secure.set(path, base64) },
    async delete({ path }: { path: string }) { secure.delete(path) },
  },
}
// @capacitor/core reads these when it loads: androidBridge makes getPlatform() 'android', and the plugin headers send
// every call on VelaHttp and VelaSecure to nativePromise, as the real bridge sends them to Kotlin.
const g = globalThis as Record<string, unknown>
g.androidBridge = { postMessage() {} }
g.Capacitor = {
  PluginHeaders: Object.entries(native).map(([name, methods]) => ({ name, methods: Object.keys(methods).map(m => ({ name: m, rtype: 'promise' })) })),
  nativePromise: (plugin: string, method: string, options: unknown) => native[plugin][method](options),
}
// ── The app's modules ──────────────────────────────────────────────────
type AccountApi = import('../../desktop/src/shared/account').AccountApi
interface Booted {
  fs: typeof import('../host/shims/fs')
  host: typeof import('../host/account')
  account: AccountApi
}
const vite: ViteDevServer = await createServer({
  configFile,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false },
  plugins: [ssrShims()],
})
/**
 * In a bundle, build/nodeShims.ts's resolver sends account.ts's `electron` and `node:fs` to host/shims. Vite's SSR
 * loader hands built-in and external imports straight to Node without asking any resolver, so here the same
 * redirects are written into the import statements of the modules the plugin covers, before Vite reads them. Without
 * this account.ts would run on the real electron package and write to the real disk.
 */
function ssrShims(): Plugin {
  const names = Object.keys(nodeShimPaths.SHIMS).map(n => n.replace(/[/]/g, '\\/')).join('|')
  const spec = new RegExp(`(\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+)(['"])(?:node:)?(${names})\\2`, 'g')
  const scope = [nodeShimPaths.desktopMain, posix(resolve(android, '../desktop/src/core')) + '/', nodeShimPaths.replaceDir]
  return {
    name: 'account-test:ssr-shims',
    enforce: 'pre',
    transform(code, id) {
      const file = posix(id.split('?')[0])
      if (!scope.some(dir => file.startsWith(dir))) return null
      return { code: code.replace(spec, (_m, lead: string, q: string, name: string) => `${lead}${q}${nodeShimPaths.SHIMS[name]}${q}`), map: null }
    },
  }
}
/** What web/boot.ts does before the renderer starts, then window.vela.account as index.ts will build it. */
async function boot(): Promise<Booted> {
  const load = (p: string) => vite.ssrLoadModule(resolve(android, p))
  const fs = await load('host/shims/fs.ts') as Booted['fs']
  const device = await load('host/native/device.ts') as typeof import('../host/native/device')
  await device.loadDeviceInfo()
  await fs.initFs()
  const host = await load('host/account.ts') as Booted['host']
  return { fs, host, account: host.createAccount().account }
}
/** The app closing and opening again: every module starts over and the files come back from VelaSecure. */
async function restart(before: Booted): Promise<Booted> {
  await before.fs.flushFs()
  vite.moduleGraph.invalidateAll()
  // Capacitor itself lives on across the restart here (it's global), so it warns as the reloaded modules register
  // VelaHttp and VelaSecure again and hands back the same plugins. In the app a restart reloads Capacitor too.
  const warn = console.warn
  console.warn = (...args: unknown[]) => { if (!/already registered/.test(String(args[0]))) warn(...args) }
  const after = await boot().finally(() => { console.warn = warn })
  check('restart loads fresh modules', after.fs !== before.fs && after.host !== before.host)
  return after
}
const header = (r: NativeRequest | undefined, name: string) => r?.headers.filter(([n]) => n.toLowerCase() === name.toLowerCase()).map(([, v]) => v)
const savedSession = () => {
  const b64 = secure.get(SESSION_FILE)
  return b64 === undefined ? null : JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as { username: string; token: string; accountKey: string }
}
try {
  let app = await boot()
  const last = () => sent[sent.length - 1]
  // ── The device name ─────────────────────────────────────────────────
  same('device name from the phone', app.host.androidDeviceName(), 'Vela on Pixel 8')
  same('device name with spaces tidied', app.host.androidDeviceName('  Huzaifah’s   Galaxy S24  '), 'Vela on Huzaifah’s Galaxy S24')
  same('device name when the phone has none', app.host.androidDeviceName('   '), 'Vela on Android device')
  const long = app.host.androidDeviceName('A'.repeat(80))
  check('long device name fits the server limit', long.length <= 64 && long.endsWith('…') && long.startsWith('Vela on AAAA'), long)
  const emoji = app.host.androidDeviceName('📱'.repeat(40))
  check('long device name cut by whole characters', emoji.length <= 64 && !/[\uD800-\uDBFF]…$/.test(emoji) && emoji.endsWith('…'), emoji)
  // ── Signed out ──────────────────────────────────────────────────────
  same('signed out status', await app.account.status(), { username: null, accountKey: null })
  let before = sent.length
  same('signed-in call while signed out is a 401', await app.account.call('devices'), { status: 401, data: { error: { code: 'unauthorized' } } })
  check('and sends nothing', sent.length === before)
  same('unknown action', await app.account.call('nope'), { status: 400, data: { error: { code: 'invalid_request' } } })
  same('revoke with a bad id', await app.account.call('revoke:not-a-uuid'), { status: 400, data: { error: { code: 'invalid_request' } } })
  // ── Register ────────────────────────────────────────────────────────
  const weak = await app.account.call('register', { username: 'Tester_One', pin: '1111', deviceName: 'Vela on Windows' })
  same('weak PIN refused', [weak.status, weak.data.error?.code], [400, 'invalid_pin'])
  check('weak PIN saves nothing', savedSession() === null && (await app.account.status()).username === null)
  const reg = await app.account.call('register', { username: '  Tester_One ', pin: '2580', deviceName: 'Vela on Windows' })
  same('register', reg.status, 201)
  check('register answers a recovery code', typeof reg.data.recoveryCode === 'string' && reg.data.recoveryCode.length > 0)
  const regReq = last()
  same('register request', [regReq.method, regReq.url, regReq.redirect], ['POST', ENDPOINT + 'register', 'follow'])
  same('register sends JSON once', [header(regReq, 'content-type'), header(regReq, 'accept')], [['application/json'], ['application/json']])
  check('register sends no credentials', header(regReq, 'authorization')!.length === 0 && header(regReq, 'x-vela-username')!.length === 0)
  const regBody = JSON.parse(regReq.body ?? 'null')
  same('register body, with the phone’s name', regBody, { username: '  Tester_One ', pin: '2580', deviceName: 'Vela on Pixel 8' })
  const status1 = await app.account.status()
  same('status after register', status1.username, 'tester_one')
  check('account key kept', typeof status1.accountKey === 'string' && /^[0-9a-f-]{36}$/.test(status1.accountKey!))
  await app.fs.flushFs()
  const file = savedSession()
  check('session written to VelaSecure', !!file && file.username === 'tester_one' && file.accountKey === status1.accountKey && /^[A-Za-z0-9_-]{43}$/.test(file.token), file)
  same('only the session file is kept', [...secure.keys()], [SESSION_FILE])
  const taken = await app.account.call('register', { username: 'tester_one', pin: '2580', deviceName: 'Vela on Windows' })
  same('taken username', [taken.status, taken.data.error?.code], [409, 'username_taken'])
  same('a failed register keeps the session', (await app.account.status()).username, 'tester_one')
  // ── Signed-in calls ─────────────────────────────────────────────────
  const st = await app.account.call('status')
  same('status call', [st.status, st.data.username], [200, 'tester_one'])
  const stReq = last()
  same('signed-in headers', [header(stReq, 'x-vela-username'), header(stReq, 'x-vela-account-key'), header(stReq, 'authorization')], [['tester_one'], [status1.accountKey], [`Bearer ${file!.token}`]])
  same('GET sends no body or Content-Type', [stReq.body, stReq.bodyBase64, header(stReq, 'content-type')], [undefined, undefined, []])
  const devices = await app.account.call('devices')
  same('devices list names the phone', devices.data.devices?.map((d: Session & { current: boolean }) => [d.device_name, d.current]), [['Vela on Pixel 8', true]])
  // The server renamed the account elsewhere (another device): status picks the new name up.
  { const a = byName.get('tester_one')!; byName.delete('tester_one'); a.username = 'tester_elsewhere'; byName.set(a.username, a) }
  const moved = await app.account.call('status')
  same('status after a rename elsewhere', [moved.status, (await app.account.status()).username], [200, 'tester_elsewhere'])
  const rn = await app.account.call('rename', { next: 'Tester_Two' })
  same('rename', [rn.status, rn.data.username], [200, 'tester_two'])
  same('rename request', [last().method, last().url, JSON.parse(last().body ?? 'null')], ['POST', ENDPOINT + 'username', { next: 'Tester_Two' }])
  same('status after rename', (await app.account.status()).username, 'tester_two')
  await app.fs.flushFs()
  same('rename saved', savedSession()?.username, 'tester_two')
  const badRename = await app.account.call('rename', { next: '9bad' })
  same('bad rename', [badRename.status, badRename.data.error?.code, (await app.account.status()).username], [400, 'invalid_request', 'tester_two'])
  // ── Backups, as cloudSync.ts and the Account pane use them ──────────
  same('no shared backup yet', (await app.account.call('downloadShared')).status, 404)
  const doc = { app: 'Vela', version: 1, favorites: [{ tmdbId: '603', type: 'movie', title: 'The Matrix' }], note: 'héllo ✓' }
  const up = await app.account.call('uploadShared', { baseRevision: 0, payload: doc })
  same('upload shared', [up.status, up.data.revision], [200, 1])
  same('upload request', [last().method, last().url, header(last(), 'content-type')], ['PUT', ENDPOINT + 'backup/shared', ['application/json']])
  const down = await app.account.call('downloadShared')
  same('download shared round trip', [down.status, down.data.revision, down.data.payload], [200, 1, doc])
  const stale = await app.account.call('uploadShared', { baseRevision: 0, payload: doc })
  same('stale upload is a conflict', [stale.status, stale.data.error?.code, stale.data.revision], [409, 'conflict', 1])
  same('desktop slot is separate', (await app.account.call('download')).status, 404)
  same('desktop backup', (await app.account.call('upload', { baseRevision: 0, payload: doc })).status, 200)
  // ── Offline ─────────────────────────────────────────────────────────
  offline = true
  same('offline is a 503', await app.account.call('status'), { status: 503, data: { error: { code: 'unavailable' } } })
  same('offline keeps the session', (await app.account.status()).username, 'tester_two')
  offline = false
  // ── A restart: the session comes back from VelaSecure ───────────────
  app = await restart(app)
  same('status after restart', (await app.account.status()).username, 'tester_two')
  same('signed-in call after restart', (await app.account.call('status')).status, 200)
  // ── A 401 on a signed-in call clears the saved session ──────────────
  // A wrong PIN on login is also a 401, but not on a signed-in call, so it signs nothing out.
  const wrong = await app.account.call('login', { username: 'tester_two', pin: '9999', deviceName: 'Vela on Windows' })
  same('wrong PIN', [wrong.status, wrong.data.error?.code, (await app.account.status()).username], [401, 'invalid_credentials', 'tester_two'])
  byName.get('tester_two')!.sessions.clear()
  const revoked = await app.account.call('downloadShared')
  same('revoked session is a 401', [revoked.status, revoked.data.error?.code], [401, 'unauthorized'])
  same('401 signs out', await app.account.status(), { username: null, accountKey: null })
  await app.fs.flushFs()
  check('401 deletes the session file', !secure.has(SESSION_FILE), [...secure.keys()])
  app = await restart(app)
  same('still signed out after restart', (await app.account.status()).username, null)
  // ── Login, logout ───────────────────────────────────────────────────
  const li = await app.account.call('login', { username: 'TESTER_TWO', pin: '2580', deviceName: 'Vela on Windows' })
  same('login', li.status, 200)
  same('login sends the phone’s name', JSON.parse(last().body ?? 'null').deviceName, 'Vela on Pixel 8')
  same('status after login', (await app.account.status()).username, 'tester_two')
  const lo = await app.account.call('logout')
  same('logout', [lo.status, last().method, last().url], [200, 'DELETE', ENDPOINT + 'session'])
  same('logout signs out', (await app.account.status()).username, null)
  await app.fs.flushFs()
  check('logout deletes the session file', !secure.has(SESSION_FILE))
  // ── Recover, revoke this device, delete the account ─────────────────
  const rec = await app.account.call('recover', { username: 'tester_two', pin: '2468', recoveryCode: byName.get('tester_two')!.recovery, deviceName: 'Vela on Windows' })
  same('recover', [rec.status, (await app.account.status()).username, JSON.parse(last().body ?? 'null').deviceName], [200, 'tester_two', 'Vela on Pixel 8'])
  const mine = (await app.account.call('devices')).data.devices.find((d: { current: boolean }) => d.current)
  const rv = await app.account.call(`revoke:${mine.device_id}`)
  same('revoking this device', [rv.status, rv.data.current, (await app.account.status()).username], [200, true, null])
  await app.account.call('login', { username: 'tester_two', pin: '2468', deviceName: 'Vela on Windows' })
  const del = await app.account.call('deleteAccount', { pin: '2468' })
  same('delete account', [del.status, last().method, (await app.account.status()).username], [200, 'DELETE', null])
  await app.fs.flushFs()
  same('nothing left in VelaSecure', [...secure.keys()], [])
  // ── Back to the front ───────────────────────────────────────────────
  // The page's visibility as Android's WebView reports it: hidden in the background, visible on return.
  const page = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState }
  page.visibilityState = 'visible'
  let syncs = 0
  app.host.onReturnToFront(() => { syncs++ }, page as never)
  const turn = (v: DocumentVisibilityState) => { page.visibilityState = v; page.dispatchEvent(new Event('visibilitychange')) }
  turn('visible')
  same('no sync without having left', syncs, 0)
  turn('hidden')
  same('none on going away', syncs, 0)
  turn('visible')
  same('one sync on coming back', syncs, 1)
  turn('visible')
  same('not again while still in front', syncs, 1)
  turn('hidden'); turn('hidden'); turn('visible')
  same('one per return', syncs, 2)
} finally {
  await vite.close()
  await new Promise(ok => http.close(ok))
}
console.log(`${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
