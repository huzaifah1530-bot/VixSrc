// `node:path` for desktop/src/main on Android: Node's POSIX rules (the shim file system's paths are POSIX, rooted at
// /vela). The working directory is `/`. Ported from Node's lib/path.js so edge cases match: `join('a', '', '..')`
// is '.', `dirname('/a/')` is '/', `extname('.bashrc')` is ''.

function normalizeString(path: string, allowAboveRoot: boolean): string {
  let res = ''
  let lastSegmentLength = 0
  let lastSlash = -1
  let dots = 0
  let code = 0
  for (let i = 0; i <= path.length; ++i) {
    if (i < path.length) code = path.charCodeAt(i)
    else if (code === 47) break
    else code = 47
    if (code === 47) {
      if (lastSlash === i - 1 || dots === 1) {
        // Empty part or '.': nothing to add.
      } else if (dots === 2) {
        if (res.length < 2 || lastSegmentLength !== 2 || !res.endsWith('..')) {
          if (res.length > 2) {
            const lastSlashIndex = res.lastIndexOf('/')
            if (lastSlashIndex === -1) { res = ''; lastSegmentLength = 0 } else {
              res = res.slice(0, lastSlashIndex)
              lastSegmentLength = res.length - 1 - res.lastIndexOf('/')
            }
            lastSlash = i
            dots = 0
            continue
          } else if (res.length !== 0) {
            res = ''
            lastSegmentLength = 0
            lastSlash = i
            dots = 0
            continue
          }
        }
        if (allowAboveRoot) {
          res += res.length > 0 ? '/..' : '..'
          lastSegmentLength = 2
        }
      } else {
        if (res.length > 0) res += '/' + path.slice(lastSlash + 1, i)
        else res = path.slice(lastSlash + 1, i)
        lastSegmentLength = i - lastSlash - 1
      }
      lastSlash = i
      dots = 0
    } else if (code === 46 && dots !== -1) {
      ++dots
    } else {
      dots = -1
    }
  }
  return res
}

export const sep = '/'
export const delimiter = ':'

export function cwd(): string { return '/' }

export function resolve(...args: string[]): string {
  let resolved = ''
  let absolute = false
  for (let i = args.length - 1; i >= -1 && !absolute; i--) {
    const path = i >= 0 ? args[i] : cwd()
    if (typeof path !== 'string') throw new TypeError('The "paths" argument must be of type string')
    if (path.length === 0) continue
    resolved = `${path}/${resolved}`
    absolute = path.charCodeAt(0) === 47
  }
  resolved = normalizeString(resolved, !absolute)
  if (absolute) return `/${resolved}`
  return resolved.length > 0 ? resolved : '.'
}

export function normalize(path: string): string {
  if (path.length === 0) return '.'
  const absolute = path.charCodeAt(0) === 47
  const trailing = path.charCodeAt(path.length - 1) === 47
  let out = normalizeString(path, !absolute)
  if (out.length === 0) { if (absolute) return '/'; return trailing ? './' : '.' }
  if (trailing) out += '/'
  return absolute ? `/${out}` : out
}

export function isAbsolute(path: string): boolean {
  return path.length > 0 && path.charCodeAt(0) === 47
}

export function join(...args: string[]): string {
  if (args.length === 0) return '.'
  let joined: string | undefined
  for (const arg of args) {
    if (typeof arg !== 'string') throw new TypeError('The "path" argument must be of type string')
    if (arg.length > 0) joined = joined === undefined ? arg : `${joined}/${arg}`
  }
  return joined === undefined ? '.' : normalize(joined)
}

export function relative(from: string, to: string): string {
  if (from === to) return ''
  from = resolve(from)
  to = resolve(to)
  if (from === to) return ''
  const fromParts = from === '/' ? [] : from.slice(1).split('/')
  const toParts = to === '/' ? [] : to.slice(1).split('/')
  let i = 0
  while (i < fromParts.length && i < toParts.length && fromParts[i] === toParts[i]) i++
  return [...fromParts.slice(i).map(() => '..'), ...toParts.slice(i)].join('/')
}

export function dirname(path: string): string {
  if (path.length === 0) return '.'
  const hasRoot = path.charCodeAt(0) === 47
  let end = -1
  let matchedSlash = true
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) { end = i; break }
    } else {
      matchedSlash = false
    }
  }
  if (end === -1) return hasRoot ? '/' : '.'
  if (hasRoot && end === 1) return '//'
  return path.slice(0, end)
}

export function basename(path: string, suffix?: string): string {
  let start = 0
  let end = -1
  let matchedSlash = true
  for (let i = path.length - 1; i >= 0; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) { start = i + 1; break }
    } else if (end === -1) {
      matchedSlash = false
      end = i + 1
    }
  }
  if (end === -1) return ''
  const base = path.slice(start, end)
  if (suffix !== undefined && suffix.length > 0 && suffix.length < base.length && base.endsWith(suffix)) {
    return base.slice(0, base.length - suffix.length)
  }
  return base
}

export function extname(path: string): string {
  let startDot = -1
  let startPart = 0
  let end = -1
  let matchedSlash = true
  let preDotState = 0
  for (let i = path.length - 1; i >= 0; --i) {
    const code = path.charCodeAt(i)
    if (code === 47) {
      if (!matchedSlash) { startPart = i + 1; break }
      continue
    }
    if (end === -1) { matchedSlash = false; end = i + 1 }
    if (code === 46) {
      if (startDot === -1) startDot = i
      else if (preDotState !== 1) preDotState = 1
    } else if (startDot !== -1) {
      preDotState = -1
    }
  }
  if (startDot === -1 || end === -1 || preDotState === 0 || (preDotState === 1 && startDot === end - 1 && startDot === startPart + 1)) {
    return ''
  }
  return path.slice(startDot, end)
}

export interface ParsedPath { root: string; dir: string; base: string; ext: string; name: string }

export function parse(path: string): ParsedPath {
  const root = isAbsolute(path) ? '/' : ''
  const base = basename(path)
  const ext = extname(path)
  // No slash before the last part (trailing slashes aside) means no folder at all, as in Node: parse('a') has dir ''.
  const trimmed = path.replace(/\/+$/, '') || (path.startsWith('/') ? '/' : '')
  const dir = trimmed.includes('/') ? dirname(path) : ''
  return { root, dir, base, ext, name: ext ? base.slice(0, base.length - ext.length) : base }
}

export function format(p: Partial<ParsedPath>): string {
  const dir = p.dir || p.root || ''
  const base = p.base || `${p.name ?? ''}${p.ext ? (p.ext.startsWith('.') ? p.ext : `.${p.ext}`) : ''}`
  if (!dir) return base
  return dir === p.root ? `${dir}${base}` : `${dir}/${base}`
}

export function toNamespacedPath(path: string): string { return path }

const path = {
  sep, delimiter, resolve, normalize, isAbsolute, join, relative, dirname, basename, extname, parse, format,
  toNamespacedPath,
  posix: undefined as unknown,
  win32: undefined as unknown,
}
path.posix = path
// There is no Windows here; code that asks for win32 rules gets the POSIX ones rather than a crash.
path.win32 = path
export const posix = path
export const win32 = path
export default path
