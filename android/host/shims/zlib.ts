// `node:zlib` for desktop/src/main on Android: the sync deflate/inflate family over fflate. SubDL's subtitle zips
// (subtitles/subdl.ts) are the user: their entries are raw deflate. Output is a Buffer, as in Node. Bad input throws
// with Node's `code` (Z_DATA_ERROR, Z_BUF_ERROR), which the desktop code catches. Streams and Brotli aren't here.
import { deflateSync as fDeflate, gunzipSync as fGunzip, gzipSync as fGzip, inflateSync as fInflate, unzlibSync, zlibSync } from 'fflate'
import { Buffer } from './buffer'
import { notOnAndroid } from './unavailable'

type Input = string | Uint8Array | ArrayBufferView | ArrayBuffer
interface Options { level?: number }

function input(data: Input): Uint8Array {
  if (typeof data === 'string') return Buffer.from(data, 'utf8')
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function wrap(fn: () => Uint8Array): Buffer {
  let out: Uint8Array
  try {
    out = fn()
  } catch (e) {
    const message = (e as Error).message || 'invalid data'
    const truncated = /unexpected EOF/i.test(message)
    throw Object.assign(new Error(truncated ? 'unexpected end of file' : message), {
      errno: truncated ? -5 : -3, code: truncated ? 'Z_BUF_ERROR' : 'Z_DATA_ERROR',
    })
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength)
}

type Level = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
const level = (o?: Options) => ({ level: (o?.level === undefined || o.level < 0 ? 6 : Math.min(9, o.level)) as Level })

export const inflateRawSync = (data: Input, _o?: Options) => wrap(() => fInflate(input(data)))
export const deflateRawSync = (data: Input, o?: Options) => wrap(() => fDeflate(input(data), level(o)))
export const inflateSync = (data: Input, _o?: Options) => wrap(() => unzlibSync(input(data)))
export const deflateSync = (data: Input, o?: Options) => wrap(() => zlibSync(input(data), level(o)))
export const gunzipSync = (data: Input, _o?: Options) => wrap(() => fGunzip(input(data)))
export const gzipSync = (data: Input, o?: Options) => wrap(() => fGzip(input(data), level(o)))

/** Node's unzipSync: gzip or zlib, whichever the header says. */
export const unzipSync = (data: Input, _o?: Options) => {
  const b = input(data)
  return b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : inflateSync(b)
}

export const brotliCompressSync = notOnAndroid('zlib.brotliCompressSync')
export const brotliDecompressSync = notOnAndroid('zlib.brotliDecompressSync')
export const createInflateRaw = notOnAndroid('zlib.createInflateRaw')
export const createDeflateRaw = notOnAndroid('zlib.createDeflateRaw')
export const createGunzip = notOnAndroid('zlib.createGunzip')
export const createGzip = notOnAndroid('zlib.createGzip')
export const createInflate = notOnAndroid('zlib.createInflate')
export const createDeflate = notOnAndroid('zlib.createDeflate')

export const constants = { Z_NO_FLUSH: 0, Z_FINISH: 4, Z_OK: 0, Z_STREAM_END: 1, Z_DATA_ERROR: -3, Z_BUF_ERROR: -5, Z_DEFAULT_COMPRESSION: -1 }

export default {
  inflateRawSync, deflateRawSync, inflateSync, deflateSync, gunzipSync, gzipSync, unzipSync, brotliCompressSync,
  brotliDecompressSync, createInflateRaw, createDeflateRaw, createGunzip, createGzip, createInflate, createDeflate, constants,
}
