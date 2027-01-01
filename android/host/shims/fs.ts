// `node:fs` for desktop/src/main on Android.
//
// The desktop keeps its secrets as small files in userData, encrypted with safeStorage (the Real-Debrid token, the
// tunnel password, the SubDL key, the account session, link pairings, the device ID), and reads them with the sync
// API. Android gives the WebView no sync file access, so this is an in-memory file system:
//
// - `initFs()` (awaited by web/boot.ts before the app starts) loads every file VelaSecure holds
//   (secure/VelaSecurePlugin.kt). After that every read is synchronous and served from memory.
// - Each change is written back to VelaSecure in the background, in the order it was made. VelaSecure encrypts with
//   an Android Keystore key, which is why the electron shim's safeStorage passes bytes through unchanged: a file is
//   encrypted once, at rest, not twice. `flushFs()` resolves when every write so far has landed.
// - Paths are POSIX. What app.getPath() and os.tmpdir() return lives under /vela (electron.ts). Files under /vela are
//   kept, except /vela/temp; anything else lasts until the app closes, like a tmpfs.
// - A kept file's path (without the /vela/ prefix) must pass the same rule as SecurePaths in SecureStore.kt; a bad one
//   fails at once with EINVAL rather than later in the background.
//
// Errors carry Node's `code` (ENOENT, EEXIST, EISDIR, ENOTDIR, ENOTEMPTY, EINVAL), so `catch` blocks that test it work.
// Streams and file handles (createReadStream, open, …) don't exist here and throw if called; desktop modules that
// need them (downloads, the caches) get Android versions through host/replace/.
import { Capacitor, registerPlugin } from '@capacitor/core'
import { Buffer, type BufferEncoding } from './buffer'
import { deviceInfoSync } from '../native/device'
import { notOnAndroid } from './unavailable'
import { dirname, resolve } from './path'

export type { BufferEncoding }
export type PathLike = string | URL | Uint8Array
type Data = string | Uint8Array | ArrayBufferView
type WriteOptions = BufferEncoding | { encoding?: BufferEncoding | null; flag?: string; mode?: number } | null | undefined
type ReadOptions = BufferEncoding | { encoding?: BufferEncoding | null; flag?: string } | null | undefined

export interface SecureBackend {
  readAll(): Promise<{ files: Record<string, string> }>
  write(req: { path: string; base64: string }): Promise<void>
  delete(req: { path: string }): Promise<void>
}

const VelaSecure = registerPlugin<SecureBackend>('VelaSecure')

export const ROOT = '/vela'
const KEPT = `${ROOT}/`
const TEMP = `${ROOT}/temp`

interface FileEntry { data: Uint8Array; mtimeMs: number; birthtimeMs: number }
const files = new Map<string, FileEntry>()
const dirs = new Map<string, number>([['/', Date.now()]])
let backend: SecureBackend | null = null
let queue: Promise<void> = Promise.resolve()

// ── Errors ────────────────────────────────────────────────────────────

const ERRORS: Record<string, [number, string]> = {
  ENOENT: [-2, 'no such file or directory'],
  EEXIST: [-17, 'file already exists'],
  EISDIR: [-21, 'illegal operation on a directory'],
  ENOTDIR: [-20, 'not a directory'],
  ENOTEMPTY: [-39, 'directory not empty'],
  EINVAL: [-22, 'invalid argument'],
  EPERM: [-1, 'operation not permitted'],
}

function fsError(code: keyof typeof ERRORS, syscall: string, path: string, dest?: string): Error {
  const [errno, text] = ERRORS[code]
  const message = `${code}: ${text}, ${syscall} '${path}'${dest ? ` -> '${dest}'` : ''}`
  return Object.assign(new Error(message), { errno, code, syscall, path, ...(dest ? { dest } : {}) })
}

// ── Paths ─────────────────────────────────────────────────────────────

function toPath(p: PathLike): string {
  if (typeof p === 'string') return resolve(p)
  if (p instanceof URL) {
    if (p.protocol !== 'file:') throw new TypeError('The URL must be of scheme file')
    return resolve(decodeURIComponent(p.pathname))
  }
  return resolve(new TextDecoder().decode(p))
}

/** SecurePaths.isValid in SecureStore.kt. */
const PART = /^[A-Za-z0-9._@+=, -]{1,100}$/
export function isSecurePath(rel: string): boolean {
  if (!rel || rel.length > 400 || rel.startsWith('/') || rel.endsWith('/')) return false
  const parts = rel.split('/')
  return parts.length <= 8 && parts.every(p => p !== '.' && p !== '..' && PART.test(p) && !p.endsWith('.vstmp'))
}

function kept(path: string): string | null {
  if (!path.startsWith(KEPT) || path === TEMP || path.startsWith(`${TEMP}/`)) return null
  return path.slice(KEPT.length)
}

function checkKeepable(path: string, syscall: string) {
  const rel = kept(path)
  if (rel !== null && !isSecurePath(rel)) throw fsError('EINVAL', syscall, path)
}

// ── Write-through ─────────────────────────────────────────────────────

function enqueue(job: () => Promise<void>, what: string) {
  queue = queue.then(job).catch(e => { console.error(`VelaSecure ${what} failed`, e) })
}

function persistWrite(path: string, data: Uint8Array) {
  const rel = kept(path)
  if (rel === null || !backend) return
  const b = backend
  const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
  enqueue(() => b.write({ path: rel, base64 }), `write ${rel}`)
}

function persistDelete(path: string) {
  const rel = kept(path)
  if (rel === null || !backend) return
  const b = backend
  enqueue(() => b.delete({ path: rel }), `delete ${rel}`)
}

/**
 * Loads VelaSecure's files into memory. web/boot.ts awaits it before the renderer starts. Off Android (the
 * screenshot harness, the Node tests) there is nothing to load unless a backend is passed in.
 */
export async function initFs(custom?: SecureBackend): Promise<void> {
  backend = custom ?? (Capacitor.getPlatform() === 'android' ? VelaSecure : null)
  if (!backend) return
  let loaded: Record<string, string> = {}
  try {
    loaded = (await backend.readAll()).files ?? {}
  } catch (e) {
    console.error('VelaSecure readAll failed; starting with no saved files', e)
  }
  const now = Date.now()
  for (const [rel, base64] of Object.entries(loaded)) {
    if (!isSecurePath(rel)) continue
    const path = `${KEPT}${rel}`
    mkdirp(dirname(path))
    files.set(path, { data: new Uint8Array(Buffer.from(base64, 'base64')), mtimeMs: now, birthtimeMs: now })
  }
}

/** Resolves once every change made so far has reached VelaSecure. */
export function flushFs(): Promise<void> {
  return queue
}

/** Forgets everything in memory, without touching VelaSecure. Tests only. */
export function resetFsForTests() {
  files.clear()
  dirs.clear()
  dirs.set('/', Date.now())
  backend = null
  queue = Promise.resolve()
}

// ── Internals ─────────────────────────────────────────────────────────

function mkdirp(path: string): string | undefined {
  let first: string | undefined
  const missing: string[] = []
  for (let p = path; !dirs.has(p); p = dirname(p)) {
    if (files.has(p)) throw fsError('ENOTDIR', 'mkdir', path)
    missing.push(p)
    if (p === '/') break
  }
  for (const p of missing.reverse()) { dirs.set(p, Date.now()); first ??= p }
  return first
}

function parentMustExist(path: string, syscall: string) {
  const parent = dirname(path)
  if (files.has(parent)) throw fsError('ENOTDIR', syscall, path)
  if (!dirs.has(parent)) throw fsError('ENOENT', syscall, path)
}

function toBytes(data: Data, encoding?: BufferEncoding | null): Uint8Array {
  if (typeof data === 'string') return new Uint8Array(Buffer.from(data, (encoding ?? 'utf8') as never))
  if (data instanceof Uint8Array) return new Uint8Array(data)
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
}

function encodingOf(options: ReadOptions | WriteOptions): BufferEncoding | null {
  if (!options) return null
  if (typeof options === 'string') return options
  return options.encoding ?? null
}

function childrenOf(dir: string): string[] {
  const prefix = dir === '/' ? '/' : `${dir}/`
  const names = new Set<string>()
  for (const p of [...files.keys(), ...dirs.keys()]) {
    if (p !== dir && p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0])
  }
  return [...names].sort()
}

// ── Stats ─────────────────────────────────────────────────────────────

export class Stats {
  dev = 0; ino = 0; mode: number; nlink = 1; uid = 0; gid = 0; rdev = 0; blksize = 4096
  size: number; blocks: number
  atimeMs: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number
  atime: Date; mtime: Date; ctime: Date; birthtime: Date
  private readonly dir: boolean
  constructor(dir: boolean, size: number, mtimeMs: number, birthtimeMs: number) {
    this.dir = dir
    this.mode = dir ? 0o40755 : 0o100644
    this.size = size
    this.blocks = Math.ceil(size / 512)
    this.atimeMs = this.mtimeMs = this.ctimeMs = mtimeMs
    this.birthtimeMs = birthtimeMs
    this.atime = new Date(mtimeMs); this.mtime = new Date(mtimeMs); this.ctime = new Date(mtimeMs)
    this.birthtime = new Date(birthtimeMs)
  }
  isFile() { return !this.dir }
  isDirectory() { return this.dir }
  isSymbolicLink() { return false }
  isFIFO() { return false }
  isSocket() { return false }
  isBlockDevice() { return false }
  isCharacterDevice() { return false }
}

export class Dirent {
  constructor(readonly name: string, readonly parentPath: string, private readonly dir: boolean) {}
  get path() { return this.parentPath }
  isFile() { return !this.dir }
  isDirectory() { return this.dir }
  isSymbolicLink() { return false }
  isFIFO() { return false }
  isSocket() { return false }
  isBlockDevice() { return false }
  isCharacterDevice() { return false }
}

export interface StatsFs { type: number; bsize: number; blocks: number; bfree: number; bavail: number; files: number; ffree: number }

// ── The sync API ──────────────────────────────────────────────────────

export function existsSync(p: PathLike): boolean {
  try { const path = toPath(p); return files.has(path) || dirs.has(path) } catch { return false }
}

export function readFileSync(path: PathLike, options: BufferEncoding | { encoding: BufferEncoding; flag?: string }): string
export function readFileSync(path: PathLike, options?: { encoding?: null; flag?: string } | null): Buffer
export function readFileSync(path: PathLike, options?: ReadOptions): string | Buffer
export function readFileSync(p: PathLike, options?: ReadOptions): string | Buffer {
  const path = toPath(p)
  if (dirs.has(path)) throw fsError('EISDIR', 'read', path)
  const f = files.get(path)
  if (!f) throw fsError('ENOENT', 'open', path)
  const buf = Buffer.from(f.data)
  const enc = encodingOf(options)
  return enc ? buf.toString(enc as never) : buf
}

export function writeFileSync(p: PathLike, data: Data, options?: WriteOptions): void {
  const path = toPath(p)
  const flag = typeof options === 'object' && options ? options.flag : undefined
  if (flag?.startsWith('a')) return appendFileSync(p, data, options)
  if (dirs.has(path)) throw fsError('EISDIR', 'open', path)
  if (flag?.includes('x') && files.has(path)) throw fsError('EEXIST', 'open', path)
  parentMustExist(path, 'open')
  checkKeepable(path, 'open')
  const now = Date.now()
  const bytes = toBytes(data, encodingOf(options))
  files.set(path, { data: bytes, mtimeMs: now, birthtimeMs: files.get(path)?.birthtimeMs ?? now })
  persistWrite(path, bytes)
}

export function appendFileSync(p: PathLike, data: Data, options?: WriteOptions): void {
  const path = toPath(p)
  const old = files.get(path)
  if (!old) return writeFileSync(p, data, typeof options === 'object' && options ? { ...options, flag: 'w' } : options)
  const add = toBytes(data, encodingOf(options))
  const next = new Uint8Array(old.data.length + add.length)
  next.set(old.data)
  next.set(add, old.data.length)
  files.set(path, { data: next, mtimeMs: Date.now(), birthtimeMs: old.birthtimeMs })
  persistWrite(path, next)
}

export function unlinkSync(p: PathLike): void {
  const path = toPath(p)
  if (dirs.has(path)) throw fsError('EPERM', 'unlink', path)
  if (!files.delete(path)) throw fsError('ENOENT', 'unlink', path)
  persistDelete(path)
}

export function mkdirSync(p: PathLike, options?: { recursive?: boolean; mode?: number } | number): string | undefined {
  const path = toPath(p)
  const recursive = typeof options === 'object' && options?.recursive === true
  if (recursive) {
    if (files.has(path)) throw fsError('EEXIST', 'mkdir', path)
    return mkdirp(path)
  }
  if (dirs.has(path) || files.has(path)) throw fsError('EEXIST', 'mkdir', path)
  parentMustExist(path, 'mkdir')
  dirs.set(path, Date.now())
  return undefined
}

export function rmSync(p: PathLike, options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number }): void {
  const path = toPath(p)
  if (files.has(path)) { files.delete(path); persistDelete(path); return }
  if (!dirs.has(path)) { if (options?.force) return; throw fsError('ENOENT', 'rm', path) }
  if (!options?.recursive) {
    throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), { code: 'ERR_FS_EISDIR' })
  }
  removeTree(path)
}

export function rmdirSync(p: PathLike, options?: { recursive?: boolean }): void {
  const path = toPath(p)
  if (files.has(path)) throw fsError('ENOTDIR', 'rmdir', path)
  if (!dirs.has(path)) throw fsError('ENOENT', 'rmdir', path)
  if (options?.recursive) return removeTree(path)
  if (childrenOf(path).length) throw fsError('ENOTEMPTY', 'rmdir', path)
  dirs.delete(path)
}

function removeTree(path: string) {
  const prefix = `${path}/`
  for (const f of [...files.keys()]) if (f.startsWith(prefix)) { files.delete(f); persistDelete(f) }
  for (const d of [...dirs.keys()]) if (d === path || d.startsWith(prefix)) dirs.delete(d)
  if (path === '/') dirs.set('/', Date.now())
}

export function statSync(p: PathLike, options: { throwIfNoEntry: false; bigint?: false }): Stats | undefined
export function statSync(p: PathLike, options?: { throwIfNoEntry?: true; bigint?: false }): Stats
export function statSync(p: PathLike, options?: { throwIfNoEntry?: boolean; bigint?: false }): Stats | undefined {
  const path = toPath(p)
  const f = files.get(path)
  if (f) return new Stats(false, f.data.length, f.mtimeMs, f.birthtimeMs)
  const d = dirs.get(path)
  if (d !== undefined) return new Stats(true, 4096, d, d)
  if (options?.throwIfNoEntry === false) return undefined
  throw fsError('ENOENT', 'stat', path)
}

export const lstatSync = statSync

/** The data partition's size and free space, as read at boot (deviceInfo), in 4 KiB blocks. */
export function statfsSync(_p?: PathLike): StatsFs {
  const info = deviceInfoSync()
  const bsize = 4096
  const free = Math.floor(info.diskFreeBytes / bsize)
  return { type: 0, bsize, blocks: Math.floor(info.diskBytes / bsize), bfree: free, bavail: free, files: 0, ffree: 0 }
}

export function readdirSync(p: PathLike, options: { withFileTypes: true; encoding?: BufferEncoding }): Dirent[]
export function readdirSync(p: PathLike, options?: BufferEncoding | { withFileTypes?: false; encoding?: BufferEncoding } | null): string[]
export function readdirSync(p: PathLike, options?: BufferEncoding | { withFileTypes?: boolean; encoding?: BufferEncoding } | null): string[] | Dirent[] {
  const path = toPath(p)
  if (files.has(path)) throw fsError('ENOTDIR', 'scandir', path)
  if (!dirs.has(path)) throw fsError('ENOENT', 'scandir', path)
  const names = childrenOf(path)
  if (typeof options === 'object' && options?.withFileTypes) {
    return names.map(n => new Dirent(n, path, dirs.has(path === '/' ? `/${n}` : `${path}/${n}`)))
  }
  return names
}

export function renameSync(from: PathLike, to: PathLike): void {
  const a = toPath(from)
  const b = toPath(to)
  if (a === b) return
  const f = files.get(a)
  if (f) {
    if (dirs.has(b)) throw fsError('EISDIR', 'rename', a, b)
    parentMustExist(b, 'rename')
    checkKeepable(b, 'rename')
    files.delete(a)
    files.set(b, f)
    persistWrite(b, f.data)
    persistDelete(a)
    return
  }
  if (!dirs.has(a)) throw fsError('ENOENT', 'rename', a, b)
  if (b.startsWith(`${a}/`)) throw fsError('EINVAL', 'rename', a, b)
  if (files.has(b)) throw fsError('ENOTDIR', 'rename', a, b)
  if (dirs.has(b) && childrenOf(b).length) throw fsError('ENOTEMPTY', 'rename', a, b)
  parentMustExist(b, 'rename')
  const prefix = `${a}/`
  const moves = [...files.entries()].filter(([p]) => p.startsWith(prefix)).map(([p, e]) => [p, b + p.slice(a.length), e] as const)
  for (const [, np] of moves) checkKeepable(np, 'rename')
  for (const d of [...dirs.keys()]) if (d === a || d.startsWith(prefix)) { const t = dirs.get(d)!; dirs.delete(d); dirs.set(b + d.slice(a.length), t) }
  for (const [op, np, e] of moves) { files.delete(op); files.set(np, e); persistWrite(np, e.data); persistDelete(op) }
}

export function copyFileSync(src: PathLike, dest: PathLike, mode = 0): void {
  const a = toPath(src)
  const b = toPath(dest)
  const f = files.get(a)
  if (!f) throw fsError(dirs.has(a) ? 'EISDIR' : 'ENOENT', 'copyfile', a, b)
  // COPYFILE_EXCL
  if (mode & 1 && (files.has(b) || dirs.has(b))) throw fsError('EEXIST', 'copyfile', a, b)
  writeFileSync(b, f.data)
}

export function cpSync(src: PathLike, dest: PathLike, options?: { recursive?: boolean; force?: boolean; errorOnExist?: boolean }): void {
  const a = toPath(src)
  const b = toPath(dest)
  if (files.has(a)) {
    if (files.has(b) && options?.force === false) { if (options.errorOnExist) throw fsError('EEXIST', 'cp', a, b); return }
    mkdirp(dirname(b))
    return writeFileSync(b, files.get(a)!.data)
  }
  if (!dirs.has(a)) throw fsError('ENOENT', 'cp', a, b)
  if (!options?.recursive) throw Object.assign(new Error(`Recursive option is required to copy a directory: ${a}`), { code: 'ERR_FS_EISDIR' })
  mkdirp(b)
  for (const name of childrenOf(a)) cpSync(`${a}/${name}`, `${b}/${name}`, options)
}

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4 }
export const F_OK = 0, R_OK = 4, W_OK = 2, X_OK = 1

export function accessSync(p: PathLike, _mode?: number): void {
  const path = toPath(p)
  if (!files.has(path) && !dirs.has(path)) throw fsError('ENOENT', 'access', path)
}

export function realpathSync(p: PathLike): string {
  const path = toPath(p)
  if (!files.has(path) && !dirs.has(path)) throw fsError('ENOENT', 'realpath', path)
  return path
}

export function mkdtempSync(prefix: string): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  const path = toPath(prefix + Array.from(bytes, b => chars[b % chars.length]).join(''))
  mkdirSync(path)
  return path
}

export function truncateSync(p: PathLike, len = 0): void {
  const path = toPath(p)
  const f = files.get(path)
  if (!f) throw fsError('ENOENT', 'open', path)
  const next = new Uint8Array(len)
  next.set(f.data.subarray(0, len))
  writeFileSync(path, next)
}

// ── Callback and promise forms, over the sync ones ────────────────────

type Callback<T> = (err: Error | null, value?: T) => void

function callbackify<A extends unknown[], R>(fn: (...args: A) => R) {
  return (...args: [...A, Callback<R>] | A) => {
    const last = args[args.length - 1]
    const cb = typeof last === 'function' ? (last as Callback<R>) : null
    const rest = (cb ? args.slice(0, -1) : args) as A
    queueMicrotask(() => {
      let value: R
      try { value = fn(...rest) } catch (e) { cb?.(e as Error); return }
      cb?.(null, value)
    })
  }
}

function promisify<A extends unknown[], R>(fn: (...args: A) => R) {
  return (...args: A) => new Promise<R>((ok, fail) => { try { ok(fn(...args)) } catch (e) { fail(e) } })
}

export const readFile = callbackify(readFileSync as (p: PathLike, o?: ReadOptions) => string | Buffer)
export const writeFile = callbackify(writeFileSync)
export const appendFile = callbackify(appendFileSync)
export const unlink = callbackify(unlinkSync)
export const mkdir = callbackify(mkdirSync)
export const rm = callbackify(rmSync)
export const rmdir = callbackify(rmdirSync)
export const stat = callbackify(statSync as (p: PathLike) => Stats)
export const lstat = stat
export const rename = callbackify(renameSync)
export const readdir = callbackify(readdirSync as (p: PathLike, o?: BufferEncoding | { withFileTypes?: boolean } | null) => string[] | Dirent[])
export const access = callbackify(accessSync)
export const copyFile = callbackify(copyFileSync)
export const statfs = callbackify(statfsSync)
export const cp = callbackify(cpSync)

/** `fs.exists` is deprecated in Node, but its callback takes only the answer. */
export function exists(p: PathLike, cb: (exists: boolean) => void) { queueMicrotask(() => cb(existsSync(p))) }

export const promises = {
  readFile: promisify(readFileSync as (p: PathLike, o?: ReadOptions) => string | Buffer) as {
    (p: PathLike, o: BufferEncoding | { encoding: BufferEncoding }): Promise<string>
    (p: PathLike, o?: { encoding?: null } | null): Promise<Buffer>
  },
  writeFile: promisify(writeFileSync),
  appendFile: promisify(appendFileSync),
  unlink: promisify(unlinkSync),
  mkdir: promisify(mkdirSync),
  rm: promisify(rmSync),
  rmdir: promisify(rmdirSync),
  stat: promisify(statSync as (p: PathLike) => Stats),
  lstat: promisify(statSync as (p: PathLike) => Stats),
  rename: promisify(renameSync),
  readdir: promisify(readdirSync as (p: PathLike, o?: BufferEncoding | { withFileTypes?: boolean } | null) => string[]),
  access: promisify(accessSync),
  copyFile: promisify(copyFileSync),
  cp: promisify(cpSync),
  statfs: promisify(statfsSync),
  realpath: promisify(realpathSync),
  mkdtemp: promisify(mkdtempSync),
  truncate: promisify(truncateSync),
  open: notOnAndroid('fs.promises.open') as any,
  constants,
}

// ── Streams and descriptors: not here ─────────────────────────────────
export const createReadStream: any = notOnAndroid('fs.createReadStream')
export const createWriteStream: any = notOnAndroid('fs.createWriteStream')
export const open: any = notOnAndroid('fs.open')
export const openSync: any = notOnAndroid('fs.openSync')
export const readSync: any = notOnAndroid('fs.readSync')
export const writeSync: any = notOnAndroid('fs.writeSync')
export const closeSync: any = notOnAndroid('fs.closeSync')
export const fstatSync: any = notOnAndroid('fs.fstatSync')
export const watch: any = notOnAndroid('fs.watch')
export const watchFile: any = notOnAndroid('fs.watchFile')
export const unwatchFile: any = notOnAndroid('fs.unwatchFile')
export const symlinkSync: any = notOnAndroid('fs.symlinkSync')
export const linkSync: any = notOnAndroid('fs.linkSync')
export const chmodSync: any = notOnAndroid('fs.chmodSync')
export const utimesSync: any = notOnAndroid('fs.utimesSync')

export default {
  existsSync, readFileSync, writeFileSync, appendFileSync, unlinkSync, mkdirSync, rmSync, rmdirSync, statSync, lstatSync,
  statfsSync, readdirSync, renameSync, copyFileSync, cpSync, accessSync, realpathSync, mkdtempSync, truncateSync,
  readFile, writeFile, appendFile, unlink, mkdir, rm, rmdir, stat, lstat, rename, readdir, access, copyFile, statfs, cp,
  exists, promises, constants, F_OK, R_OK, W_OK, X_OK, Stats, Dirent,
  createReadStream, createWriteStream, open, openSync, readSync, writeSync, closeSync, fstatSync, watch, watchFile,
  unwatchFile, symlinkSync, linkSync, chmodSync, utimesSync,
}
