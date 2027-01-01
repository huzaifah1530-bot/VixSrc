// npm run test:shims: checks that the Node and Electron stand-ins in host/shims (and nativeFetch) behave as the real
// ones do for the desktop modules the Android host reuses, by running the same inputs through both and comparing.
//
// The shims are loaded through Vite with the app's own config (vite.config.ts, so build/nodeShims.ts is in play),
// then compared with node:crypto, node:zlib and node:path here in Node. A last step builds a small entry that imports
// the reused desktop modules, which fails if anything Node-only reaches the output.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib'
import { build, createServer } from 'vite'

const android = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const desktopMain = resolve(android, '../desktop/src/main')
const configFile = resolve(android, 'vite.config.ts')

let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes++; return }
  failures++
  console.error(`FAIL ${name}${detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
const same = (name: string, a: unknown, b: unknown) => check(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b })
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
function outcome(fn: () => Uint8Array): string {
  try { return 'ok:' + hex(fn()) } catch { return 'throws' }
}
async function rejects(p: Promise<unknown>): Promise<unknown> {
  try { await p; return null } catch (e) { return e }
}

const server = await createServer({
  configFile,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false },
})

try {
  const load = (rel: string) => server.ssrLoadModule(resolve(android, rel))
  const crypto = await load('host/shims/crypto.ts')
  const zlib = await load('host/shims/zlib.ts')
  const path = await load('host/shims/path.ts')
  const fs = await load('host/shims/fs.ts')
  const electron = await load('host/shims/electron.ts')
  const { Buffer: ShimBuffer } = await load('host/shims/buffer.ts')
  const http = await load('host/native/http.ts')
  const unavailable = await load('host/shims/unavailable.ts')

  // ── crypto: hashes and HMAC ─────────────────────────────────────────
  const inputs = ['', 'abc', 'héllo wörld ✓ 日本', 'x'.repeat(1000), randomBytes(333)]
  for (const alg of ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512']) {
    for (const input of inputs) {
      const want = createHash(alg).update(input).digest()
      same(`createHash ${alg} buffer`, hex(crypto.createHash(alg).update(input).digest()), hex(want))
      for (const enc of ['hex', 'base64', 'base64url'] as const) {
        same(`createHash ${alg} ${enc}`, crypto.createHash(alg).update(input).digest(enc), createHash(alg).update(input).digest(enc))
      }
      // In pieces, as a stream would feed it.
      const s = crypto.createHash(alg)
      const bytes = typeof input === 'string' ? Buffer.from(input) : input
      for (let i = 0; i < bytes.length; i += 7) s.update(bytes.subarray(i, i + 7))
      same(`createHash ${alg} chunked`, s.digest('hex'), want.toString('hex'))
    }
    for (const key of ['k', 'MpCdnT0k3n!9f2K#xQ7vL5mR8wN1pY4s', randomBytes(200)]) {
      same(`createHmac ${alg}`, crypto.createHmac(alg, key).update('message|a/b').digest('hex'), createHmac(alg, key).update('message|a/b').digest('hex'))
    }
  }
  check('digest twice throws', (() => { const h = crypto.createHash('sha256'); h.digest(); try { h.digest(); return false } catch { return true } })())
  for (const alg of ['sha256', 'sha512']) {
    const ikm = randomBytes(32), salt = randomBytes(16), info = Buffer.from('vixscr-link-v1')
    same(`hkdfSync ${alg}`, hex(new Uint8Array(crypto.hkdfSync(alg, ikm, salt, info, 64))), hex(new Uint8Array(hkdfSync(alg, ikm, salt, info, 64))))
  }
  check('timingSafeEqual same', crypto.timingSafeEqual(Buffer.from('abc'), Buffer.from('abc')) === true)
  check('timingSafeEqual differ', crypto.timingSafeEqual(Buffer.from('abc'), Buffer.from('abd')) === false)
  check('randomBytes', crypto.randomBytes(70_000).length === 70_000)
  check('randomUUID', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(crypto.randomUUID()))

  // ── crypto: AES-CBC exactly as resolvers/animekai.ts uses it ────────
  // pad() and decryptSources() copied from animekai.ts, run once with Node's Buffer/createDecipheriv and once with the shims.
  const ENC_KEY = 'i?LMTAx0Q6,:}50U', ENC_IV = "W0;27ToaUpl_P%'c"
  type Buf = typeof Buffer
  const megaplay = (B: Buf, decipher: typeof createDecipheriv) => {
    const pad = (s: string, len: number) => { const b = B.alloc(len); B.from(s, 'utf8').copy(b, 0, 0, len); return b }
    return (enc: string): string | null => {
      try {
        let cipher = B.from(enc.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, ''), 'base64')
        cipher = cipher.subarray(0, cipher.length - (cipher.length % 16))
        if (!cipher.length) return null
        const d = decipher('aes-256-cbc', pad(ENC_KEY, 32), pad(ENC_IV, 16))
        d.setAutoPadding(false)
        let plain = B.concat([d.update(cipher), d.final()])
        const p = plain[plain.length - 1]
        if (p >= 1 && p <= 16 && plain.subarray(plain.length - p).every(b => b === p)) plain = plain.subarray(0, plain.length - p)
        return plain.toString('utf8')
      } catch {
        return null
      }
    }
  }
  const nodeMega = megaplay(Buffer, createDecipheriv)
  const shimMega = megaplay(ShimBuffer as Buf, crypto.createDecipheriv as typeof createDecipheriv)
  const pad = (s: string, len: number) => { const b = Buffer.alloc(len); Buffer.from(s, 'utf8').copy(b, 0, 0, len); return b }
  for (let n = 0; n < 80; n++) {
    const json = JSON.stringify({ sources: [{ file: `https://cdn.example/${'a'.repeat(n)}/master.m3u8` }], tracks: [], n })
    const c = createCipheriv('aes-256-cbc', pad(ENC_KEY, 32), pad(ENC_IV, 16))
    const enc = Buffer.concat([c.update(json), c.final()]).toString('base64url')
    same(`animekai decrypt n=${n}`, shimMega(enc), nodeMega(enc))
    check(`animekai decrypt n=${n} is the JSON`, shimMega(enc) === json)
  }
  for (const junk of ['', '***', 'AAAA', randomBytes(31).toString('base64'), randomBytes(48).toString('base64')]) {
    same(`animekai junk ${junk.length}`, shimMega(junk), nodeMega(junk))
  }
  // The streaming contract: each update() returns what Node's returns, with and without auto padding.
  for (const keyLen of [16, 24, 32]) {
    const alg = `aes-${keyLen * 8}-cbc`
    for (let len = 0; len < 70; len += 3) {
      const key = randomBytes(keyLen), iv = randomBytes(16)
      const c = createCipheriv(alg, key, iv)
      const ct = Buffer.concat([c.update(randomBytes(len)), c.final()])
      for (const autoPadding of [true, false]) {
        for (const cuts of [[ct.length], [5, ct.length], [16, 17, 32, ct.length], [1, 2, 3, ct.length]]) {
          const a = createDecipheriv(alg, key, iv); a.setAutoPadding(autoPadding)
          const b = crypto.createDecipheriv(alg, key, iv); b.setAutoPadding(autoPadding)
          let at = 0
          const pa: string[] = [], pb: string[] = []
          for (const cut of cuts) { const part = ct.subarray(at, Math.min(cut, ct.length)); at = Math.min(cut, ct.length); pa.push(hex(a.update(part))); pb.push(hex(b.update(part))) }
          pa.push(outcome(() => a.final())); pb.push(outcome(() => b.final()))
          same(`decipher ${alg} len=${len} pad=${autoPadding} cuts=${cuts.join(',')}`, pb, pa)
        }
      }
    }
    // Random bytes as ciphertext: bad padding must fail (or, rarely, succeed) the same way.
    for (let i = 0; i < 40; i++) {
      const key = randomBytes(keyLen), iv = randomBytes(16), ct = randomBytes(32)
      const a = createDecipheriv(alg, key, iv), b = crypto.createDecipheriv(alg, key, iv)
      same(`decipher ${alg} random padding`, outcome(() => Buffer.concat([b.update(ct), b.final()])), outcome(() => Buffer.concat([a.update(ct), a.final()])))
    }
  }
  check('decipher bad key length', outcome(() => crypto.createDecipheriv('aes-256-cbc', randomBytes(16), randomBytes(16))) === 'throws')

  // ── Buffer: base64url, which buffer@6 lacks and the shim adds ───────
  for (let n = 0; n < 40; n++) {
    const b = randomBytes(n)
    same(`base64url encode ${n}`, ShimBuffer.from(b).toString('base64url'), b.toString('base64url'))
    same(`base64url decode ${n}`, hex(ShimBuffer.from(b.toString('base64url'), 'base64url')), hex(b))
    same(`base64url decode padded ${n}`, hex(ShimBuffer.from(b.toString('base64'), 'base64url')), hex(b))
  }
  check('Buffer.isEncoding base64url', ShimBuffer.isEncoding('base64url'))
  same('Buffer.byteLength base64url', ShimBuffer.byteLength('AQID_-8', 'base64url'), Buffer.byteLength('AQID_-8', 'base64url'))

  // ── zlib ────────────────────────────────────────────────────────────
  for (const data of [Buffer.alloc(0), Buffer.from('hello hello hello hello'), randomBytes(5000), Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n'.repeat(500))]) {
    same(`inflateRawSync(node deflate) ${data.length}`, hex(zlib.inflateRawSync(deflateRawSync(data))), hex(data))
    same(`node inflate(deflateRawSync) ${data.length}`, hex(inflateRawSync(zlib.deflateRawSync(data))), hex(data))
    same(`gunzipSync(node gzip) ${data.length}`, hex(zlib.gunzipSync(gzipSync(data))), hex(data))
    check(`inflateRawSync returns a Buffer ${data.length}`, ShimBuffer.isBuffer(zlib.inflateRawSync(deflateRawSync(data))))
  }
  const bad = (() => { try { zlib.inflateRawSync(Buffer.from([0xff, 0xff, 0xff, 0xff])); return null } catch (e) { return (e as { code?: string }).code } })()
  check('inflateRawSync bad data code', bad === 'Z_DATA_ERROR' || bad === 'Z_BUF_ERROR', bad)

  // ── path (POSIX) ────────────────────────────────────────────────────
  const joins = [[], [''], ['a', 'b'], ['/a', 'b/', '../c'], ['a', '', '..'], ['/vela/userData', 'x.bin'], ['a//b', './c'], ['..', 'a'], ['/', '..', 'a'], ['a/', '/b'], ['.', '.']]
  for (const args of joins) same(`join ${JSON.stringify(args)}`, path.join(...args), posix.join(...args))
  for (const args of [['a'], ['/a', 'b'], ['/a', '/b', 'c'], ['a', '..', '..'], ['/vela', './x/../y'], ['']]) {
    same(`resolve ${JSON.stringify(args)}`, path.resolve(...args), posix.resolve('/', ...args))
  }
  const names = ['', '/', '//', 'a', '/a', '/a/', 'a/b/c.txt', '/a/b.tar.gz', '.bashrc', 'a/.b', 'a.', '..', '../a', 'a/b/', '/vela/userData/realdebrid.bin', 'x..y', '...']
  for (const p of names) {
    same(`dirname ${p}`, path.dirname(p), posix.dirname(p))
    same(`basename ${p}`, path.basename(p), posix.basename(p))
    same(`basename ${p} .txt`, path.basename(p, '.txt'), posix.basename(p, '.txt'))
    same(`extname ${p}`, path.extname(p), posix.extname(p))
    same(`normalize ${p}`, path.normalize(p), posix.normalize(p))
    same(`isAbsolute ${p}`, path.isAbsolute(p), posix.isAbsolute(p))
    same(`parse ${p}`, path.parse(p), posix.parse(p))
  }
  for (const [a, b] of [['/a/b', '/a/c'], ['/a', '/a/b/c'], ['/a/b/c', '/a'], ['/', '/x'], ['/x', '/']]) same(`relative ${a} ${b}`, path.relative(a, b), posix.relative(a, b))

  // ── fs over a stand-in VelaSecure ───────────────────────────────────
  const disk = new Map<string, string>([['userData/realdebrid.bin', Buffer.from('saved-token').toString('base64')], ['userData/bad/../x', 'AA==']])
  const calls: string[] = []
  const backend = {
    readAll: async () => ({ files: Object.fromEntries(disk) }),
    write: async ({ path: p, base64 }: { path: string; base64: string }) => { calls.push(`write ${p}`); disk.set(p, base64) },
    delete: async ({ path: p }: { path: string }) => { calls.push(`delete ${p}`); disk.delete(p) },
  }
  fs.resetFsForTests()
  await fs.initFs(backend)
  const userData = electron.app.getPath('userData')
  same('getPath userData', userData, '/vela/userData')
  check('getPath makes the folder', fs.existsSync(userData) && fs.statSync(userData).isDirectory())
  same('preloaded file', fs.readFileSync('/vela/userData/realdebrid.bin', 'utf8'), 'saved-token')
  check('preload skips a bad path', !fs.existsSync('/vela/x'))
  // The desktop's own pattern (resolvers/torrentio.ts): encrypt with safeStorage, write, read back, decrypt.
  const tokenPath = path.join(userData, 'tunnel.bin')
  fs.writeFileSync(tokenPath, electron.safeStorage.encryptString('{"address":"http://192.168.1.2:7777"}'))
  same('safeStorage round trip', electron.safeStorage.decryptString(fs.readFileSync(tokenPath)), '{"address":"http://192.168.1.2:7777"}')
  check('readFileSync without encoding is a Buffer', ShimBuffer.isBuffer(fs.readFileSync(tokenPath)))
  fs.appendFileSync(tokenPath, '!')
  same('appendFileSync', fs.readFileSync(tokenPath, 'utf8'), '{"address":"http://192.168.1.2:7777"}!')
  same('statSync size', fs.statSync(tokenPath).size, 38)
  check('statSync throwIfNoEntry false', fs.statSync('/vela/nope', { throwIfNoEntry: false }) === undefined)
  const code = (fn: () => unknown) => { try { fn(); return 'none' } catch (e) { return (e as { code?: string }).code } }
  same('read missing ENOENT', code(() => fs.readFileSync('/vela/userData/missing.bin')), 'ENOENT')
  same('unlink missing ENOENT', code(() => fs.unlinkSync('/vela/userData/missing.bin')), 'ENOENT')
  same('write without parent ENOENT', code(() => fs.writeFileSync('/vela/userData/no/such/x', 'a')), 'ENOENT')
  same('mkdir existing EEXIST', code(() => fs.mkdirSync(userData)), 'EEXIST')
  same('read a folder EISDIR', code(() => fs.readFileSync(userData)), 'EISDIR')
  same('bad kept name EINVAL', code(() => fs.writeFileSync('/vela/userData/a:b', 'x')), 'EINVAL')
  same('mkdir recursive returns first made', fs.mkdirSync('/vela/userData/a/b/c', { recursive: true }), '/vela/userData/a')
  fs.writeFileSync('/vela/userData/a/b/c/one.txt', 'one')
  fs.writeFileSync('/vela/userData/a/two.txt', 'two')
  same('readdirSync', fs.readdirSync('/vela/userData/a'), ['b', 'two.txt'])
  same('readdirSync withFileTypes', fs.readdirSync('/vela/userData/a', { withFileTypes: true }).map((d: { name: string; isDirectory(): boolean }) => [d.name, d.isDirectory()]), [['b', true], ['two.txt', false]])
  fs.renameSync('/vela/userData/a', '/vela/userData/z')
  same('rename folder moves files', fs.readFileSync('/vela/userData/z/b/c/one.txt', 'utf8'), 'one')
  check('rename folder leaves nothing behind', !fs.existsSync('/vela/userData/a'))
  fs.rmSync('/vela/userData/z', { recursive: true, force: true })
  check('rmSync recursive', !fs.existsSync('/vela/userData/z/two.txt'))
  same('rmSync missing without force', code(() => fs.rmSync('/vela/userData/z')), 'ENOENT')
  fs.rmSync('/vela/userData/z', { force: true })
  fs.writeFileSync(path.join(electron.app.getPath('temp'), 'scratch'), 'x')
  fs.unlinkSync('/vela/userData/realdebrid.bin')
  await fs.flushFs()
  same('write-through calls in order', calls, [
    'write userData/tunnel.bin', 'write userData/tunnel.bin',
    'write userData/a/b/c/one.txt', 'write userData/a/two.txt',
    'write userData/z/b/c/one.txt', 'delete userData/a/b/c/one.txt', 'write userData/z/two.txt', 'delete userData/a/two.txt',
    'delete userData/z/b/c/one.txt', 'delete userData/z/two.txt',
    'delete userData/realdebrid.bin',
  ])
  same('persisted state', [...disk.keys()].filter(k => !k.includes('..')).sort(), ['userData/tunnel.bin'])
  same('persisted bytes', Buffer.from(disk.get('userData/tunnel.bin')!, 'base64').toString(), '{"address":"http://192.168.1.2:7777"}!')
  check('temp is not persisted', !calls.some(c => c.includes('temp')))
  // A fresh start reads back what was written.
  fs.resetFsForTests()
  await fs.initFs(backend)
  same('reload after restart', fs.readFileSync('/vela/userData/tunnel.bin', 'utf8'), '{"address":"http://192.168.1.2:7777"}!')
  same('promises.readFile', await fs.promises.readFile('/vela/userData/tunnel.bin', 'utf8'), '{"address":"http://192.168.1.2:7777"}!')
  fs.resetFsForTests()

  // ── electron and unavailable modules ────────────────────────────────
  const notOn = (fn: () => unknown) => { try { fn(); return 'ran' } catch (e) { return (e as { code?: string }).code } }
  same('shell.openExternal throws only when called', notOn(() => electron.shell.openExternal('https://x')), 'ERR_NOT_ON_ANDROID')
  same('new BrowserWindow throws', notOn(() => new electron.BrowserWindow({})), 'ERR_NOT_ON_ANDROID')
  check('reading a stub is harmless', notOn(() => { void electron.screen.getPrimaryDisplay; return String(electron.screen) }) === 'ran')
  check('a stub is not a thenable', (electron.session as { then?: unknown }).then === undefined)
  check('NotOnAndroidError message', notOn(() => unavailable.notOnAndroid('child_process.spawn')()) === 'ERR_NOT_ON_ANDROID')

  // ── nativeFetch over a stand-in VelaHttp ────────────────────────────
  type Req = { id: string; url: string; method: string; headers: [string, string][]; body?: string; bodyBase64?: string; redirect: string }
  let last: Req | null = null
  const aborts: string[] = []
  let reply: (r: Req) => Promise<unknown> = async () => ({ status: 200, statusText: 'OK', headers: [], url: last!.url, redirected: false, bodyBase64: '' })
  const plugin = {
    request: (r: Req) => { last = r; return reply(r) },
    abort: async ({ id }: { id: string }) => { aborts.push(id) },
  }
  const f = http.createNativeFetch(plugin)
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  reply = async () => ({
    status: 200, statusText: 'OK', url: 'https://example.com/final', redirected: true, bodyBase64: b64('{"a":1}'),
    headers: [['Content-Type', 'application/json'], ['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['X-Two', '1'], ['X-Two', '2']],
  })
  const res = await f('https://example.com/start', { headers: { 'User-Agent': 'UA', Referer: 'https://ref.example/', Origin: 'https://ref.example', Cookie: 'c=1' } })
  same('request headers kept', last!.headers, [['User-Agent', 'UA'], ['Referer', 'https://ref.example/'], ['Origin', 'https://ref.example'], ['Cookie', 'c=1']])
  same('request method/redirect', [last!.method, last!.redirect], ['GET', 'follow'])
  const copy = res.clone()
  same('response json', await res.json(), { a: 1 })
  same('response url/redirected', [res.url, res.redirected, res.status, res.ok], ['https://example.com/final', true, 200, true])
  same('response Set-Cookie kept', res.headers.getSetCookie(), ['a=1', 'b=2'])
  same('response repeated header', res.headers.get('x-two'), '1, 2')
  same('clone keeps url and headers', [copy.url, copy.headers.getSetCookie().length], ['https://example.com/final', 2])
  await f('https://example.com/', { headers: new Headers([['referer', 'https://h.example/']]) })
  same('Headers object kept', last!.headers, [['referer', 'https://h.example/']])
  await f('https://example.com/', { method: 'post', body: 'plain' })
  same('string body', [last!.method, last!.body, last!.headers], ['POST', 'plain', [['Content-Type', 'text/plain;charset=UTF-8']]])
  await f('https://example.com/', { method: 'POST', body: new URLSearchParams({ q: 'a b', n: '1' }) })
  same('form body', [Buffer.from(last!.bodyBase64!, 'base64').toString(), last!.headers], ['q=a+b&n=1', [['Content-Type', 'application/x-www-form-urlencoded;charset=UTF-8']]])
  await f('https://example.com/', { method: 'PUT', body: new Uint8Array([1, 2, 255]), headers: { 'content-type': 'application/octet-stream' } })
  same('bytes body, caller content-type', [last!.bodyBase64, last!.headers], [Buffer.from([1, 2, 255]).toString('base64'), [['content-type', 'application/octet-stream']]])
  await f('https://example.com/', { method: 'POST', body: new Blob(['zip'], { type: 'application/zip' }) })
  same('blob body', [Buffer.from(last!.bodyBase64!, 'base64').toString(), last!.headers], ['zip', [['Content-Type', 'application/zip']]])
  await f(new Request('https://example.com/r', { method: 'POST', body: 'from request', headers: { 'X-A': '1' } }))
  same('Request input', [last!.url, last!.method, last!.body ?? Buffer.from(last!.bodyBase64!, 'base64').toString()], ['https://example.com/r', 'POST', 'from request'])
  check('GET with body is a TypeError', (await rejects(f('https://example.com/', { body: 'x' }))) instanceof TypeError)
  check('bad URL is a TypeError', (await rejects(f('not a url'))) instanceof TypeError)
  await f('https://example.com/', { redirect: 'manual' })
  same('redirect manual', last!.redirect, 'manual')
  reply = async () => ({ status: 302, statusText: 'Found', headers: [['Location', '/next']], url: 'https://example.com/', redirected: false, bodyBase64: '' })
  const manual = await f('https://example.com/', { redirect: 'manual' })
  same('manual 302 readable', [manual.status, manual.headers.get('location')], [302, '/next'])
  const redirErr = await rejects(f('https://example.com/', { redirect: 'error' })) as TypeError
  same('redirect error', [redirErr instanceof TypeError, redirErr?.message], [true, 'fetch failed'])
  reply = async () => ({ status: 204, statusText: 'No Content', headers: [], url: 'https://example.com/', redirected: false, bodyBase64: '' })
  const empty = await f('https://example.com/')
  same('204 null body', [empty.status, empty.body, await empty.text()], [204, null, ''])
  reply = async () => ({ status: 101, statusText: 'Switching Protocols', headers: [], url: 'https://example.com/', redirected: false, bodyBase64: '' })
  const info = await f('https://example.com/')
  same('1xx status kept', [info.status, info.ok, info.statusText], [101, false, 'Switching Protocols'])
  reply = async () => { throw Object.assign(new Error('Unable to resolve host "nope.invalid"'), { code: 'ENOTFOUND' }) }
  const dns = await rejects(f('https://nope.invalid/')) as TypeError & { cause?: { code?: string; message?: string } }
  same('network error like Node', [dns instanceof TypeError, dns.message, dns.cause?.code], [true, 'fetch failed', 'ENOTFOUND'])
  const pre = new AbortController(); pre.abort()
  const lastBefore = last
  const preErr = await rejects(f('https://example.com/', { signal: pre.signal })) as DOMException
  same('already aborted, nothing sent', [preErr?.name, last === lastBefore && aborts.length === 0], ['AbortError', true])
  reply = () => new Promise(() => {})
  const mid = new AbortController()
  const pending = rejects(f('https://example.com/slow', { signal: mid.signal }))
  await new Promise(r => setTimeout(r, 5))
  mid.abort()
  const midErr = await pending as DOMException
  same('abort mid-flight', [midErr?.name, aborts.length === 1 && aborts[0] === last!.id], ['AbortError', true])
  const timeoutErr = await rejects(f('https://example.com/slow', { signal: AbortSignal.timeout(20) })) as DOMException
  same('AbortSignal.timeout', [timeoutErr?.name, aborts.length], ['TimeoutError', 2])

  // ── The build plugin itself ─────────────────────────────────────────
  const transformed = async (rel: string) => (await server.transformRequest(resolve(desktopMain, rel), { ssr: true }))?.code ?? ''
  const httpCode = await transformed('http.ts')
  check('http.ts gets nativeFetch', httpCode.includes('host/native/http.ts') && /nativeFetch/.test(httpCode), httpCode.slice(0, 300))
  check('tvmaze.ts gets nativeFetch', (await transformed('tvmaze.ts')).includes('host/native/http.ts'))
  const subdl = await transformed('subtitles/subdl.ts')
  check('subdl.ts gets Buffer', subdl.includes('host/shims/buffer.ts'))
  // Built-ins stay as written in an SSR transform; what they resolve to is the plugin's answer.
  const subdlFile = resolve(desktopMain, 'subtitles/subdl.ts')
  for (const [spec, file] of [['node:zlib', 'zlib.ts'], ['electron', 'electron.ts'], ['node:fs', 'fs.ts'], ['node:path', 'path.ts'], ['node:crypto', 'crypto.ts'], ['node:os', 'os.ts'], ['node:child_process', 'child_process.ts'], ['fs/promises', 'fsPromises.ts']]) {
    const r = await server.pluginContainer.resolveId(spec, subdlFile)
    check(`${spec} resolves to host/shims/${file}`, !!r?.id.replace(/\\/g, '/').endsWith(`android/host/shims/${file}`), r?.id)
  }
  const outside = await server.pluginContainer.resolveId('node:fs', resolve(android, '../desktop/src/renderer/main.tsx'))
  check('renderer imports are not redirected', !outside?.id.includes('host/shims'), outside?.id)
  const align = await transformed('subtitles/align.ts')
  check('align.ts gets setImmediate', align.includes('host/shims/process.ts'))
  const replaced = await server.pluginContainer.resolveId('../device', resolve(desktopMain, 'resolvers/torrentio.ts'))
  check('device.ts is replaced by host/replace/device.ts', !!replaced?.id.replace(/\\/g, '/').endsWith('android/host/replace/device.ts'), replaced?.id)
  const deviceMod = await load('host/replace/device.ts')
  const summary = deviceMod.deviceSummary()
  check('device header decodes', summary.platform === 'android' && /^[0-9a-f-]{36}$/.test(String(summary.id)), summary)
  check('device header is base64url', /^[A-Za-z0-9_-]+$/.test(deviceMod.deviceHeader()))

  // The Kotlin plugin's default User-Agent is the desktop's.
  const ua = /DESKTOP_UA\s*=\s*'([^']+)'/.exec(readFileSync(resolve(desktopMain, 'http.ts'), 'utf8'))?.[1]
  const kt = /DESKTOP_UA\s*=\s*"([^"]+)"/.exec(readFileSync(resolve(android, 'native/app/src/main/java/com/vela/app/http/VelaHttpPlugin.kt'), 'utf8'))?.[1]
  check('VelaHttpPlugin.DESKTOP_UA matches desktop/src/main/http.ts', !!ua && ua === kt, { ua, kt })
} finally {
  await server.close()
}

// ── A production build of the reused desktop modules ──────────────────
// Fails (through build/nodeShims.ts's check) if electron or a Node built-in reaches the output.
const work = mkdtempSync(join(tmpdir(), 'vela-shims-'))
try {
  const entry = join(work, 'entry.ts')
  const mods = ['../host/basics', '../host/replace/device'].map(m => resolve(android, 'scripts', m))
    .concat(['account', 'skip', 'resolvers/animekai', 'resolvers/streams', 'resolvers/torrentio', 'resolvers/tunnel', 'subtitles/subdl', 'subtitles/thirdParty', 'subtitles/align'].map(m => resolve(desktopMain, m)))
  writeFileSync(entry, mods.map((m, i) => `import * as m${i} from ${JSON.stringify(m.replace(/\\/g, '/'))}`).join('\n') + `\nexport { ${mods.map((_, i) => `m${i}`).join(', ')} }\n`)
  try {
    await build({
      configFile,
      logLevel: 'error',
      build: { outDir: join(work, 'out'), emptyOutDir: true, write: true, rolldownOptions: { input: entry, preserveEntrySignatures: 'strict' } },
    })
    passes++
  } catch (e) {
    check('build of the reused desktop modules', false, (e as Error).message)
  }
  // And the check catches a built-in that slips through (here from a file the shims don't cover).
  const leak = join(work, 'leak.ts')
  writeFileSync(leak, `import { readFileSync } from 'node:fs'\nexport const read = readFileSync\n`)
  let caught = ''
  try {
    await build({ configFile, logLevel: 'silent', build: { outDir: join(work, 'out2'), emptyOutDir: true, rolldownOptions: { input: leak, preserveEntrySignatures: 'strict' } } })
  } catch (e) {
    caught = (e as Error).message
  }
  check('the build check refuses a Node built-in', caught.includes('still depends on Node'), caught.slice(0, 300))
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
