// `node:crypto` for desktop/src/main on Android, built on @noble/hashes and @noble/ciphers (the same audited
// libraries the desktop's link uses) and the WebView's crypto.getRandomValues.
//
// Implemented, byte for byte as Node (npm run test:shims compares them with Node's own output):
// - randomUUID, randomBytes, randomInt, getRandomValues, timingSafeEqual
// - createHash / createHmac: md5, sha1, sha224, sha256, sha384, sha512; digest to a Buffer or 'hex' / 'base64' /
//   'base64url' / 'latin1'
// - hkdfSync for those hashes
// - createDecipheriv for aes-128/192/256-cbc (MegaPlay in resolvers/animekai.ts), streaming like Node: with auto
//   padding on, `update` holds back the last block until `final`, which checks and removes PKCS#7 padding.
// Everything else (keys, X25519, ciphers this app doesn't use) throws NotOnAndroidError when called.
import { cbc } from '@noble/ciphers/aes.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { md5, sha1 } from '@noble/hashes/legacy.js'
import { sha224, sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import type { CHash } from '@noble/hashes/utils.js'
import { Buffer, type BufferEncoding } from './buffer'
import { notOnAndroid } from './unavailable'

type BinaryLike = string | Uint8Array | ArrayBufferView
type Hasher = CHash

const HASHES: Record<string, Hasher> = { md5, sha1, sha224, sha256, sha384, sha512 }

function hasher(algorithm: string): Hasher {
  const h = HASHES[algorithm.toLowerCase().replace(/^rsa-/, '').replace('sha-', 'sha')]
  if (!h) throw Object.assign(new Error('Digest method not supported'), { code: 'ERR_CRYPTO_INVALID_DIGEST' })
  return h
}

function bytes(data: BinaryLike, encoding?: BufferEncoding): Uint8Array {
  if (typeof data === 'string') return Buffer.from(data, (encoding ?? 'utf8') as never)
  if (data instanceof Uint8Array) return data
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function output(out: Uint8Array, encoding?: BufferEncoding): Buffer | string {
  const buf = Buffer.from(out.buffer, out.byteOffset, out.byteLength)
  return encoding ? buf.toString(encoding as never) : buf
}

// ── Random ────────────────────────────────────────────────────────────

export function getRandomValues<T extends ArrayBufferView>(array: T): T {
  // crypto.getRandomValues takes at most 65,536 bytes per call.
  const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  for (let i = 0; i < view.length; i += 65_536) globalThis.crypto.getRandomValues(view.subarray(i, i + 65_536) as Uint8Array<ArrayBuffer>)
  return array
}

export function randomBytes(size: number): Buffer
export function randomBytes(size: number, callback: (err: Error | null, buf: Buffer) => void): void
export function randomBytes(size: number, callback?: (err: Error | null, buf: Buffer) => void): Buffer | void {
  if (!Number.isInteger(size) || size < 0) throw new RangeError(`The value of "size" is out of range. Received ${size}`)
  const buf = getRandomValues(Buffer.alloc(size))
  if (!callback) return buf
  queueMicrotask(() => callback(null, buf))
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID()
}

/** A uniform integer in [min, max), as Node's (rejection sampling, no modulo bias). */
export function randomInt(min: number, max?: number): number {
  if (max === undefined) { max = min; min = 0 }
  const range = max - min
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || range <= 0 || range > 2 ** 48) {
    throw new RangeError('The "max" argument must be greater than "min" and the range at most 2^48')
  }
  const limit = 2 ** 48 - (2 ** 48 % range)
  for (;;) {
    const b = getRandomValues(new Uint8Array(6))
    const n = b.reduce((acc, x) => acc * 256 + x, 0)
    if (n < limit) return min + (n % range)
  }
}

export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  const x = bytes(a), y = bytes(b)
  if (x.length !== y.length) {
    throw Object.assign(new RangeError('Input buffers must have the same byte length'), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' })
  }
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

// ── Hashes ────────────────────────────────────────────────────────────

interface Updatable { update(b: Uint8Array): unknown; digest(): Uint8Array }

class Digest {
  private done = false
  constructor(private readonly state: Updatable) {}
  update(data: BinaryLike, inputEncoding?: BufferEncoding): this {
    if (this.done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' })
    this.state.update(bytes(data, inputEncoding))
    return this
  }
  digest(): Buffer
  digest(encoding: BufferEncoding): string
  digest(encoding?: BufferEncoding): Buffer | string {
    if (this.done) throw Object.assign(new Error('Digest already called'), { code: 'ERR_CRYPTO_HASH_FINALIZED' })
    this.done = true
    return output(this.state.digest(), encoding)
  }
}

export type Hash = Digest
export type Hmac = Digest

export function createHash(algorithm: string): Hash {
  return new Digest(hasher(algorithm).create())
}

export function createHmac(algorithm: string, key: BinaryLike): Hmac {
  return new Digest(hmac.create(hasher(algorithm), bytes(key)))
}

export function hkdfSync(digest: string, ikm: BinaryLike, salt: BinaryLike, info: BinaryLike, keylen: number): ArrayBuffer {
  const out = hkdf(hasher(digest), bytes(ikm), bytes(salt), bytes(info), keylen)
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer
}

export function getHashes(): string[] {
  return Object.keys(HASHES)
}

// ── AES-CBC decryption ────────────────────────────────────────────────

const CBC_KEYS: Record<string, number> = { 'aes-128-cbc': 16, 'aes-192-cbc': 24, 'aes-256-cbc': 32 }

function badDecrypt(): Error {
  return Object.assign(new Error('error:1C800064:Provider routines::bad decrypt'), {
    library: 'Provider routines', reason: 'bad decrypt', code: 'ERR_OSSL_BAD_DECRYPT',
  })
}

export class Decipher {
  private readonly key: Uint8Array
  private iv: Uint8Array
  private pending = new Uint8Array(0)
  private autoPadding = true
  private finished = false

  constructor(key: Uint8Array, iv: Uint8Array) {
    this.key = key.slice()
    this.iv = iv.slice()
  }

  setAutoPadding(autoPadding = true): this {
    this.autoPadding = autoPadding
    return this
  }

  update(data: BinaryLike, inputEncoding?: BufferEncoding): Buffer
  update(data: BinaryLike, inputEncoding: BufferEncoding | undefined, outputEncoding: BufferEncoding): string
  update(data: BinaryLike, inputEncoding?: BufferEncoding, outputEncoding?: BufferEncoding): Buffer | string {
    if (this.finished) throw Object.assign(new Error('Unsupported state'), { code: 'ERR_CRYPTO_INVALID_STATE' })
    const input = bytes(data, inputEncoding)
    const all = new Uint8Array(this.pending.length + input.length)
    all.set(this.pending)
    all.set(input, this.pending.length)
    let usable = all.length - (all.length % 16)
    // With padding on, the last whole block may be the padding: Node keeps it back until final().
    if (this.autoPadding && usable === all.length && usable > 0) usable -= 16
    this.pending = all.slice(usable)
    return output(this.decryptBlocks(all.subarray(0, usable)), outputEncoding)
  }

  final(): Buffer
  final(outputEncoding: BufferEncoding): string
  final(outputEncoding?: BufferEncoding): Buffer | string {
    if (this.finished) throw Object.assign(new Error('Unsupported state'), { code: 'ERR_CRYPTO_INVALID_STATE' })
    this.finished = true
    if (!this.autoPadding) {
      if (this.pending.length) throw Object.assign(new Error('error:1C80006B:Provider routines::wrong final block length'), { code: 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH' })
      return output(new Uint8Array(0), outputEncoding)
    }
    if (this.pending.length !== 16) throw Object.assign(new Error('error:1C80006B:Provider routines::wrong final block length'), { code: 'ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH' })
    const last = this.decryptBlocks(this.pending)
    const n = last[15]
    if (n < 1 || n > 16) throw badDecrypt()
    for (let i = 16 - n; i < 16; i++) if (last[i] !== n) throw badDecrypt()
    return output(last.slice(0, 16 - n), outputEncoding)
  }

  private decryptBlocks(blocks: Uint8Array): Uint8Array {
    if (!blocks.length) return new Uint8Array(0)
    const plain = cbc(this.key, this.iv, { disablePadding: true }).decrypt(blocks)
    // CBC chains on the ciphertext: the next call starts from this call's last block.
    this.iv = blocks.slice(blocks.length - 16)
    return plain
  }
}

export function createDecipheriv(algorithm: string, key: BinaryLike, iv: BinaryLike): Decipher {
  const keyLen = CBC_KEYS[algorithm.toLowerCase()]
  if (!keyLen) throw Object.assign(new Error(`${algorithm} is not available on Android`), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' })
  const k = bytes(key), v = bytes(iv)
  if (k.length !== keyLen) throw Object.assign(new RangeError('Invalid key length'), { code: 'ERR_CRYPTO_INVALID_KEYLEN' })
  if (v.length !== 16) throw Object.assign(new TypeError('Invalid initialization vector'), { code: 'ERR_CRYPTO_INVALID_IV' })
  return new Decipher(k, v)
}

// ── Not here ──────────────────────────────────────────────────────────

export const createCipheriv = notOnAndroid('crypto.createCipheriv')
export const createPrivateKey = notOnAndroid('crypto.createPrivateKey')
export const createPublicKey = notOnAndroid('crypto.createPublicKey')
export const createSecretKey = notOnAndroid('crypto.createSecretKey')
export const diffieHellman = notOnAndroid('crypto.diffieHellman')
export const generateKeyPairSync = notOnAndroid('crypto.generateKeyPairSync')
export const generateKeyPair = notOnAndroid('crypto.generateKeyPair')
export const createSign = notOnAndroid('crypto.createSign')
export const createVerify = notOnAndroid('crypto.createVerify')
export const sign = notOnAndroid('crypto.sign')
export const verify = notOnAndroid('crypto.verify')
export const pbkdf2Sync = notOnAndroid('crypto.pbkdf2Sync')
export const scryptSync = notOnAndroid('crypto.scryptSync')
export const KeyObject = notOnAndroid('crypto.KeyObject')
export type KeyObject = any

export const webcrypto = globalThis.crypto
export const subtle = globalThis.crypto?.subtle

export default {
  getRandomValues, randomBytes, randomUUID, randomInt, timingSafeEqual, createHash, createHmac, hkdfSync, getHashes,
  createDecipheriv, createCipheriv, createPrivateKey, createPublicKey, createSecretKey, diffieHellman,
  generateKeyPairSync, generateKeyPair, createSign, createVerify, sign, verify, pbkdf2Sync, scryptSync, KeyObject,
  webcrypto, subtle,
}
