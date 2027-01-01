// Node's Buffer for the desktop main-process modules, from the npm `buffer` package. build/nodeShims.ts imports it
// into each desktop/src/main module that mentions Buffer; it is never put on window, so the renderer can't come to
// depend on it.
//
// `buffer` 6.0.3 (the current release) predates Node's 'base64url' encoding, which desktop/src/main uses for IDs,
// secrets and the tunnel's device header. It is added here, on this package's class only, matching Node: no padding
// when writing, and either alphabet (with or without padding) when reading.
import { Buffer } from 'buffer'

/** Node's encoding names (Buffer's own type for them is narrower). */
export type BufferEncoding = 'utf8' | 'utf-8' | 'base64' | 'base64url' | 'hex' | 'latin1' | 'binary' | 'ascii' | 'utf16le' | 'ucs2' | 'ucs-2'

const B = Buffer as unknown as {
  from(value: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer
  byteLength(value: unknown, encoding?: unknown): number
  isEncoding(encoding: string): boolean
}
const proto = Buffer.prototype as unknown as { toString(encoding?: string, start?: number, end?: number): string; write(...args: unknown[]): number }

const isUrl = (e: unknown) => typeof e === 'string' && e.toLowerCase() === 'base64url'

const from = B.from.bind(Buffer)
B.from = (value, encodingOrOffset, length) =>
  typeof value === 'string' && isUrl(encodingOrOffset) ? from(value, 'base64') : from(value, encodingOrOffset, length)

const byteLength = B.byteLength.bind(Buffer)
B.byteLength = (value, encoding) => byteLength(value, isUrl(encoding) ? 'base64' : encoding)

const isEncoding = B.isEncoding.bind(Buffer)
B.isEncoding = (encoding) => isUrl(encoding) || isEncoding(encoding)

const toString = proto.toString
proto.toString = function (this: Buffer, encoding?: string, start?: number, end?: number) {
  if (!isUrl(encoding)) return toString.call(this, encoding, start, end)
  return toString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const write = proto.write
proto.write = function (this: Buffer, ...args: unknown[]) {
  return write.apply(this, args.map(a => (isUrl(a) ? 'base64' : a)))
}

export { Buffer }
