// npm run test:cache - the local file cache (src/main/media/fileCache.ts) against a fake Real-Debrid / tunnel that
// counts every byte it sends: each byte crosses the network once, requests always have an end, and readers get the
// right bytes whatever order they ask in.
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BLOCK, cacheStats, configureCache, openCached, releaseCached, stopCache } from '../src/main/media/fileCache'
import { setMediaLogQuiet } from '../src/main/media/log'

setMediaLogQuiet(true)
const root = mkdtempSync(join(tmpdir(), 'vela-cache-test-'))
configureCache({ root, capBytes: 16 * 1024 ** 3, minFreeBytes: 0 })

/** Byte `i` of a fake file (cheap to make at any offset, unlikely to repeat). */
const byteAt = (i: number) => ((i * 2654435761) >>> 24) & 255
function content(from: number, to: number) {
  const b = Buffer.allocUnsafe(to - from + 1)
  for (let i = 0; i < b.length; i++) b[i] = byteAt(from + i)
  return b
}

interface Upstream { url: string; server: Server; sent: [number, number][]; ranges: string[]; status?: number; ignoreRanges?: boolean; slowAfter?: number }
async function upstream(size: number): Promise<Upstream> {
  const u: Upstream = { url: '', server: null as unknown as Server, sent: [], ranges: [] }
  u.server = createServer((req, res) => {
    if (u.status) { res.writeHead(u.status).end(); return }
    const range = String(req.headers.range ?? '')
    u.ranges.push(range)
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!m || u.ignoreRanges) {
      res.writeHead(200, { 'Content-Length': size })
      res.end(content(0, size - 1))
      u.sent.push([0, size - 1])
      return
    }
    const start = +m[1], end = m[2] ? Math.min(+m[2], size - 1) : size - 1
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 })
    // Sent in 64 KB pieces so an early close really stops it.
    let at = start
    const pump = () => {
      while (at <= end) {
        const to = Math.min(end, at + 65535)
        const ok = res.write(content(at, to))
        u.sent.push([at, to])
        at = to + 1
        if (!ok) { res.once('drain', pump); return }
      }
      res.end()
    }
    res.on('close', () => { at = end + 1 })
    pump()
  })
  await new Promise<void>(r => u.server.listen(0, '127.0.0.1', () => r()))
  u.url = `http://127.0.0.1:${(u.server.address() as AddressInfo).port}/m/token/file.mkv`
  return u
}

/** Bytes the upstream sent more than once. */
function repeated(sent: [number, number][]) {
  const s = [...sent].sort((a, b) => a[0] - b[0])
  let dup = 0, reach = -1
  for (const [a, b] of s) {
    if (a <= reach) dup += Math.min(b, reach) - a + 1
    reach = Math.max(reach, b)
  }
  return dup
}
const total = (sent: [number, number][]) => sent.reduce((n, [a, b]) => n + b - a + 1, 0)

async function get(url: string, range?: string, limit?: number): Promise<{ status: number; body: Buffer; headers: Headers }> {
  const controller = new AbortController()
  const res = await fetch(url, { headers: range ? { Range: range } : {}, signal: controller.signal })
  const parts: Buffer[] = []
  let got = 0
  try {
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      parts.push(Buffer.from(c))
      got += c.byteLength
      if (limit !== undefined && got >= limit) { controller.abort(); break }
    }
  } catch (e) {
    if (limit === undefined) throw e
  }
  return { status: res.status, body: Buffer.concat(parts), headers: res.headers }
}

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).stack); process.exitCode = 1 }
  releaseCached()
}
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms))

async function main() {
  const SIZE = 40 * 1024 * 1024 + 12345 // not a whole number of blocks

  await test('a whole read gets the right bytes, in bounded requests, each byte once', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    assert.equal(c.size, SIZE)
    const r = await get(c.url('play'))
    assert.equal(r.status, 200)
    assert.equal(r.body.length, SIZE)
    assert.ok(r.body.equals(content(0, SIZE - 1)), 'bytes differ')
    for (const range of up.ranges) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)
      assert.ok(m, `open-ended request upstream: ${range}`)
      assert.ok(+m![2] - +m![1] + 1 <= 16 * 1024 * 1024, `request over 16 MB: ${range}`)
    }
    assert.equal(repeated(up.sent), 0)
    assert.equal(total(up.sent), SIZE)
    up.server.close()
  })

  await test('ranges like FFmpeg and Chromium ask for: header, tail, middle, suffix, then again from the cache', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    const asks: [string, number, number][] = [
      ['bytes=0-49151', 0, 49151], [`bytes=${SIZE - 510010}-`, SIZE - 510010, SIZE - 1], ['bytes=20000000-20999999', 20000000, 20999999],
      ['bytes=-1000', SIZE - 1000, SIZE - 1], [`bytes=${SIZE - 1}-`, SIZE - 1, SIZE - 1]
    ]
    for (const [range, a, b] of asks) {
      const r = await get(c.url('probe'), range)
      assert.equal(r.status, 206, range)
      assert.equal(r.headers.get('content-range'), `bytes ${a}-${b}/${SIZE}`, range)
      assert.ok(r.body.equals(content(a, b)), `bytes differ for ${range}`)
    }
    await settle()
    const before = total(up.sent)
    for (const [range, a, b] of asks) assert.ok((await get(c.url('remux'), range)).body.equals(content(a, b)))
    assert.equal(total(up.sent), before, 'read again from upstream')
    assert.equal(repeated(up.sent), 0)
    assert.equal((await get(c.url('x'), `bytes=${SIZE}-`)).status, 416)
    up.server.close()
  })

  await test('two readers of the same stretch share one download', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    const [a, b] = await Promise.all([get(c.url('remux'), 'bytes=5000000-'), get(c.url('sub'), 'bytes=5000000-')])
    assert.ok(a.body.equals(b.body) && a.body.equals(content(5000000, SIZE - 1)))
    assert.equal(repeated(up.sent), 0)
    assert.equal(cacheStats('hash|file.mkv')!.refetchedBytes, 0)
    up.server.close()
  })

  await test('a reader that walks away early leaves at most a few MB fetched past what it took', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    await get(c.url('remux'), 'bytes=10000000-', 1024 * 1024)
    await settle(400)
    const past = total(up.sent) - 2 * 1024 * 1024 /* the opening request */ - 1024 * 1024
    assert.ok(past <= 8 * 1024 * 1024 + 16 * 1024 * 1024, `fetched ${(past / 1048576).toFixed(1)} MB past the reader`)
    up.server.close()
  })

  await test('a new link for the same file keeps what was downloaded', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    await get(c.url('play'), 'bytes=0-9999999')
    await settle()
    const before = total(up.sent)
    const again = await openCached(up.url.replace('/token/', '/token2/'), 'hash|file.mkv', 'file.mkv')
    assert.ok((await get(again.url('play'), 'bytes=0-9999999')).body.equals(content(0, 9999999)))
    assert.equal(total(up.sent), before)
    up.server.close()
  })

  await test('a server that ignores byte ranges is passed straight through', async () => {
    const up = await upstream(3 * 1024 * 1024)
    up.ignoreRanges = true
    const c = await openCached(up.url, 'plain|file.mkv', 'file.mkv')
    const r = await get(c.url('play'))
    assert.equal(r.body.length, 3 * 1024 * 1024)
    assert.ok(r.body.equals(content(0, 3 * 1024 * 1024 - 1)))
    up.server.close()
  })

  await test('an expired link is an error, not a hang', async () => {
    const up = await upstream(SIZE)
    up.status = 410
    await assert.rejects(openCached(up.url, 'gone|file.mkv', 'file.mkv'))
    up.server.close()
  })

  await test('over the cap, far-away packs go and reads stay right', async () => {
    const BIG = 330 * 1024 * 1024
    configureCache({ capBytes: 200 * 1024 * 1024 })
    const up = await upstream(BIG)
    const c = await openCached(up.url, 'big|file.mkv', 'file.mkv')
    const r = await get(c.url('play'))
    assert.equal(r.body.length, BIG)
    // Spot checks instead of a 330 MB comparison.
    for (const at of [0, BLOCK - 1, 100 * 1024 * 1024 + 7, BIG - 1]) assert.equal(r.body[at], byteAt(at), `byte ${at}`)
    await settle(300)
    const stats = cacheStats('big|file.mkv')!
    assert.ok(stats.storedBytes <= 200 * 1024 * 1024, `stored ${stats.storedBytes}`)
    // The head was kept (pinned): reading it costs nothing.
    const before = total(up.sent)
    assert.ok((await get(c.url('probe'), 'bytes=0-65535')).body.equals(content(0, 65535)))
    assert.equal(total(up.sent), before)
    configureCache({ capBytes: 16 * 1024 ** 3 })
    up.server.close()
  })

  stopCache()
  await settle(300)
  rmSync(root, { recursive: true, force: true })
  console.log(`${passed} passed`)
  process.exit(process.exitCode ?? 0)
}

main()
