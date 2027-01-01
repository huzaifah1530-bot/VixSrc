// `fetch` for the desktop main-process modules on Android.
//
// desktop/src/main calls Node's global fetch with headers a browser refuses to send (User-Agent, Referer, Origin,
// Cookie) and with `redirect: 'manual'` to read a Location header, and it expects no CORS. The WebView's fetch can do
// none of that, so build/nodeShims.ts gives every desktop/src/main module this function under the name `fetch`
// (an import shadows the global inside that module only), and the request goes through the VelaHttp plugin
// (native/app/src/main/java/com/vela/app/http/VelaHttpPlugin.kt, whose header comment is the wire contract).
//
// What it promises, so a desktop module behaves as it does under Node:
// - input: a URL string, URL or Request; method, headers (Headers, record or pairs, any name), body (string,
//   URLSearchParams, Blob, FormData, ArrayBuffer, typed array, ReadableStream), signal and redirect from `init`.
// - No User-Agent from the caller means the desktop's DESKTOP_UA (the plugin adds it).
// - `signal`: already aborted rejects at once with the signal's reason (an AbortError DOMException for
//   `controller.abort()`, a TimeoutError for `AbortSignal.timeout`); aborting mid-flight cancels the native call and
//   rejects the same way.
// - `redirect`: 'follow' (default), 'manual' (the 3xx comes back with its Location, as in Node; not the browser's
//   opaque redirect), 'error' (a redirect rejects).
// - Network failures reject with `TypeError: fetch failed`, its `cause` an Error whose `code` is Node's
//   (ENOTFOUND, ECONNREFUSED, ETIMEDOUT, ECONNRESET, CERT).
// - The result is a real Response with the status, statusText, every header (Set-Cookie included, which a
//   constructed Response would drop), `url` (the last address) and `redirected`. Statuses a Response can't be built
//   with (1xx) still read back as sent.
// - The body is read whole before the promise resolves (bodies here are small: JSON, HTML, subtitle zips). Media
//   never comes this way; it goes through VelaMedia.
//
// Outside the app (the screenshot harness in desktop Chromium, `npm run test:shims` in Node) there is no plugin and
// it is the platform's own fetch.
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { NativeDeviceInfo } from './device'

export interface VelaHttpRequest {
  id: string
  url: string
  method: string
  headers: [string, string][]
  body?: string
  bodyBase64?: string
  redirect: 'follow' | 'manual'
  timeoutMs?: number
}

export interface VelaHttpResponse {
  status: number
  statusText: string
  headers: [string, string][]
  url: string
  redirected: boolean
  bodyBase64: string
}

export interface VelaHttpPlugin {
  request(req: VelaHttpRequest): Promise<VelaHttpResponse>
  abort(req: { id: string }): Promise<void>
  deviceInfo(): Promise<NativeDeviceInfo>
}

export const VelaHttp = registerPlugin<VelaHttpPlugin>('VelaHttp')

const NULL_BODY = new Set([101, 103, 204, 205, 304])
const REDIRECT = new Set([301, 302, 303, 307, 308])
/** fetch upper-cases these methods whatever case they come in; any other method is sent as written. */
const NORMALIZED = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH'])

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

/** Node's error for a request that never got an answer. */
function fetchFailed(message: string, code?: string): TypeError {
  const cause = Object.assign(new Error(message), code ? { code } : {})
  return new TypeError('fetch failed', { cause })
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

function headerPairs(init: HeadersInit | undefined): [string, string][] {
  if (!init) return []
  const out: [string, string][] = []
  // A Headers made by the caller has no guard, so it keeps Referer, Cookie and the rest.
  if (init instanceof Headers) init.forEach((value, name) => { out.push([name, value]) })
  else if (Array.isArray(init)) for (const pair of init) {
    if (pair.length !== 2) throw new TypeError('Headers pairs must be [name, value]')
    out.push([String(pair[0]), String(pair[1])])
  }
  else for (const [name, value] of Object.entries(init)) out.push([name, String(value)])
  return out
}

/** The bytes and default Content-Type fetch would send for this body (Response knows every body type). */
async function encodeBody(body: BodyInit): Promise<{ text?: string; bytes?: Uint8Array; type: string | null }> {
  if (typeof body === 'string') return { text: body, type: 'text/plain;charset=UTF-8' }
  const r = new Response(body)
  return { bytes: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('content-type') }
}

function makeResponse(r: VelaHttpResponse, method: string, bytes: Uint8Array<ArrayBuffer>): Response {
  const constructible = r.status >= 200 && r.status <= 599
  const nullBody = method === 'HEAD' || NULL_BODY.has(r.status)
  let res: Response
  try {
    res = new Response(nullBody ? null : bytes, { status: constructible ? r.status : 200, statusText: r.statusText })
  } catch {
    // A reason phrase Response won't take (stray bytes from an odd server): keep the answer, drop the phrase.
    res = new Response(nullBody ? null : bytes, { status: constructible ? r.status : 200 })
  }
  // Built without a guard, so Set-Cookie and the other names a Response's own headers hide stay readable.
  const headers = new Headers()
  for (const [name, value] of r.headers) { try { headers.append(name, value) } catch { /* a name fetch can't hold */ } }
  const own: PropertyDescriptorMap = {
    headers: { value: headers },
    url: { value: r.url },
    redirected: { value: r.redirected },
  }
  if (!constructible) {
    own.status = { value: r.status }
    own.ok = { value: false }
    own.statusText = { value: r.statusText }
  }
  Object.defineProperties(res, own)
  const clone = res.clone.bind(res)
  Object.defineProperty(res, 'clone', { value: () => Object.defineProperties(clone(), own) })
  return res
}

/** fetch over the given plugin. Exported for the tests; the app uses `nativeFetch`. */
export function createNativeFetch(plugin: Pick<VelaHttpPlugin, 'request' | 'abort'>) {
  return async function velaFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const req = input instanceof Request ? input : null
    const raw = req ? req.url : input instanceof URL ? input.href : String(input)
    let url: URL
    try { url = new URL(raw) } catch { throw new TypeError(`Failed to parse URL from ${raw}`) }
    if (url.username || url.password) throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${raw}`)

    const signal = init.signal ?? req?.signal ?? null
    if (signal?.aborted) throw abortReason(signal)

    const rawMethod = init.method ?? req?.method ?? 'GET'
    const method = NORMALIZED.has(rawMethod.toUpperCase()) ? rawMethod.toUpperCase() : rawMethod
    const redirect = init.redirect ?? req?.redirect ?? 'follow'

    // init.headers replaces a Request's headers, as in fetch.
    const pairs = init.headers !== undefined ? headerPairs(init.headers) : req ? headerPairs(req.headers) : []

    let bodyInit: BodyInit | null = init.body ?? null
    if (init.body === undefined && req?.body) bodyInit = await req.arrayBuffer()
    if (bodyInit !== null && (method === 'GET' || method === 'HEAD')) throw new TypeError('Request with GET/HEAD method cannot have body.')

    const call: VelaHttpRequest = {
      id: crypto.randomUUID(),
      url: url.href,
      method,
      headers: pairs,
      redirect: redirect === 'follow' ? 'follow' : 'manual',
    }
    if (bodyInit !== null) {
      const body = await encodeBody(bodyInit)
      if (body.text !== undefined) call.body = body.text
      else if (body.bytes) call.bodyBase64 = bytesToBase64(body.bytes)
      if (body.type && !pairs.some(([n]) => n.toLowerCase() === 'content-type')) call.headers = [...pairs, ['Content-Type', body.type]]
    }

    let rejectAborted: (reason: unknown) => void = () => {}
    const aborted = new Promise<never>((_, reject) => { rejectAborted = reject })
    // It may never settle, and loses the race when it does not matter; keep that from being reported.
    aborted.catch(() => {})
    const onAbort = () => {
      void plugin.abort({ id: call.id }).catch(() => {})
      rejectAborted(abortReason(signal!))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const answer = await Promise.race([
        plugin.request(call).catch((e: { message?: string; code?: string }) => {
          if (signal?.aborted) throw abortReason(signal)
          if (e?.code === 'INVALID') throw new TypeError(e.message ?? 'Invalid request')
          throw fetchFailed(e?.message ?? 'fetch failed', e?.code)
        }),
        aborted,
      ])
      if (redirect === 'error' && REDIRECT.has(answer.status)) throw fetchFailed('unexpected redirect', 'UND_ERR_REDIRECT')
      return makeResponse(answer, method, base64ToBytes(answer.bodyBase64))
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

const viaPlugin = createNativeFetch(VelaHttp)

/** fetch with Node's freedoms on Android (see the top of this file); the platform's fetch anywhere else. */
export async function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (Capacitor.getPlatform() === 'android') return viaPlugin(input, init)
  return globalThis.fetch(input, init)
}
