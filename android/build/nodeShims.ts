// Lets the Android build import desktop main-process modules (desktop/src/main) unchanged.
//
// Those modules are written for Node and Electron. This Vite plugin, used by vite.config.ts and uitest/vite.config.ts,
// makes them run in the WebView without editing them:
//
// 1. Globals. A module in desktop/src/main that mentions `fetch`, `Buffer`, `process`, `setImmediate` or
//    `clearImmediate` gets an import of that name prepended (on its first line, so source maps stay true):
//      fetch                         → host/native/http.ts `nativeFetch` (Node's freedoms: any header, manual redirects,
//                                      no CORS, through the VelaHttp plugin)
//      Buffer                        → host/shims/buffer.ts (the npm `buffer` package, plus 'base64url')
//      process, set/clearImmediate   → host/shims/process.ts
//    An import shadows the global inside that module only. Nothing is put on window, so the renderer can't come to
//    rely on any of it. A module that declares one of these names itself is left alone for that name.
//
// 2. Built-in modules. Imports from desktop/src/main, desktop/src/core and host/replace resolve to host/shims:
//      electron → electron.ts      node:fs → fs.ts               node:fs/promises → fsPromises.ts
//      node:path → path.ts         node:crypto → crypto.ts       node:zlib → zlib.ts
//      node:os → os.ts             node:buffer → buffer.ts       node:process → process.ts
//      node:child_process, node:http, node:https, node:net → modules whose exports throw only when called
//    (the bare names, `fs` and so on, too). Any other built-in fails the build with its name, so a missing shim is
//    found when building rather than on a phone.
//
// 3. Replacement by convention. If `host/replace/<path>.ts` exists, it is used wherever `desktop/src/main/<path>.ts`
//    is imported: `host/replace/media/remux.ts` stands in for `desktop/src/main/media/remux.ts`. It must have the same
//    exports. Add a file there; never edit this plugin or the desktop file. A replacement may import the desktop
//    original it replaces (to reuse parts of it); that one import is not redirected.
//
// 4. A check. The build fails if the output still imports electron or a Node built-in, or holds Vite's empty
//    browser stand-in for one.
import { existsSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinModules } from 'node:module'
import type { Plugin } from 'vite'

const androidDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const posix = (p: string) => p.replace(/\\/g, '/')
const desktopMain = posix(resolve(androidDir, '../desktop/src/main')) + '/'
const desktopCore = posix(resolve(androidDir, '../desktop/src/core')) + '/'
const replaceDir = posix(resolve(androidDir, 'host/replace')) + '/'
const shim = (file: string) => posix(resolve(androidDir, 'host', file))

const SHIMS: Record<string, string> = {
  electron: shim('shims/electron.ts'),
  fs: shim('shims/fs.ts'),
  'fs/promises': shim('shims/fsPromises.ts'),
  path: shim('shims/path.ts'),
  'path/posix': shim('shims/path.ts'),
  crypto: shim('shims/crypto.ts'),
  zlib: shim('shims/zlib.ts'),
  os: shim('shims/os.ts'),
  buffer: shim('shims/buffer.ts'),
  process: shim('shims/process.ts'),
  child_process: shim('shims/child_process.ts'),
  http: shim('shims/nodeHttp.ts'),
  https: shim('shims/https.ts'),
  net: shim('shims/net.ts'),
}

/** Globals a desktop module may use, and where each comes from. */
const GLOBALS: { name: string; from: string; as: string }[] = [
  { name: 'fetch', from: shim('native/http.ts'), as: 'nativeFetch as fetch' },
  { name: 'Buffer', from: shim('shims/buffer.ts'), as: 'Buffer' },
  { name: 'process', from: shim('shims/process.ts'), as: 'process' },
  { name: 'setImmediate', from: shim('shims/process.ts'), as: 'setImmediate' },
  { name: 'clearImmediate', from: shim('shims/process.ts'), as: 'clearImmediate' },
]

const BUILTINS = new Set(builtinModules)
const clean = (id: string) => posix(id.split('?')[0])
const isDesktopMain = (id: string) => clean(id).startsWith(desktopMain)
const inScope = (importer: string | undefined) => {
  if (!importer) return false
  const f = clean(importer)
  return f.startsWith(desktopMain) || f.startsWith(desktopCore) || f.startsWith(replaceDir)
}

/** The shim for a built-in specifier, null if it isn't one, or throws for a built-in with no shim. */
function shimFor(source: string): string | null {
  const bare = source.startsWith('node:') ? source.slice(5) : source
  if (bare === 'electron') return SHIMS.electron
  if (!source.startsWith('node:') && !BUILTINS.has(bare)) return null
  const hit = SHIMS[bare]
  if (hit) return hit
  throw new Error(`"${source}" has no Android shim. Add one to android/host/shims and android/build/nodeShims.ts, or replace the importing module through android/host/replace/.`)
}

/** host/replace/<path> for a desktop/src/main/<path> file, if there is one. */
function replacementFor(resolved: string): string | null {
  const file = clean(resolved)
  if (!file.startsWith(desktopMain)) return null
  const rel = file.slice(desktopMain.length)
  const stem = rel.slice(0, rel.length - extname(rel).length)
  for (const ext of ['.ts', '.tsx']) {
    const candidate = replaceDir + stem + ext
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Whether the module binds `name` at its top level itself (an import or declaration), so injecting would clash. */
function declares(code: string, name: string): boolean {
  const n = name.replace(/\$/g, '\\$')
  return new RegExp(
    `\\bimport\\s+${n}\\b|\\bimport\\s*\\{[^}]*\\b(?:as\\s+)?${n}\\b[^}]*\\}|\\bimport\\s+\\*\\s+as\\s+${n}\\b|` +
    `\\b(?:const|let|var|function|class)\\s+${n}\\b`,
  ).test(code)
}

/**
 * Whether `name` appears other than as a property (`x.fetch`). Erring towards yes is harmless: an import that ends up
 * unused (the word was in a comment or an object key) is dropped by the bundler.
 */
function mentions(code: string, name: string): boolean {
  return new RegExp(`(?<![.\\w$])${name}\\b`).test(code)
}

export function nodeShims(): Plugin[] {
  return [
    {
      name: 'vela-node-shims:resolve',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        if (inScope(importer)) {
          let target: string | null
          try { target = shimFor(source) } catch (e) { this.error((e as Error).message + ` (imported by ${importer})`) }
          if (target) return target
        }
        if (!importer || !(source.startsWith('.') || source.startsWith('/') || /^[A-Za-z]:[\\/]/.test(source))) return null
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
        if (!resolved || resolved.external) return resolved
        const replacement = replacementFor(resolved.id)
        // A replacement importing its own original gets the original.
        if (!replacement || clean(importer) === replacement) return resolved
        return replacement
      },
    },
    {
      name: 'vela-node-shims:globals',
      transform(code, id) {
        if (!isDesktopMain(id) || !/\.[cm]?[jt]sx?$/.test(clean(id))) return null
        const byModule = new Map<string, string[]>()
        for (const g of GLOBALS) {
          if (!mentions(code, g.name) || declares(code, g.name)) continue
          byModule.set(g.from, [...(byModule.get(g.from) ?? []), g.as])
        }
        if (!byModule.size) return null
        const imports = [...byModule].map(([from, names]) => `import { ${names.join(', ')} } from ${JSON.stringify(from)};`).join('')
        // Same line as the module's first line: every later line keeps its number, so the source map stays right.
        return { code: imports + code, map: null }
      },
    },
    {
      name: 'vela-node-shims:check',
      apply: 'build',
      generateBundle(_options, bundle) {
        const problems: string[] = []
        const builtin = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)["'](node:[^"']+|electron)["']/g
        for (const out of Object.values(bundle)) {
          if (out.type !== 'chunk') continue
          for (const m of out.code.matchAll(builtin)) problems.push(`${out.fileName} imports "${m[1]}"`)
          for (const imp of [...out.imports, ...out.dynamicImports]) {
            const bare = imp.startsWith('node:') ? imp.slice(5) : imp
            if (imp === 'electron' || BUILTINS.has(bare)) problems.push(`${out.fileName} imports "${imp}"`)
          }
          for (const id of out.moduleIds) {
            if (id.includes('__vite-browser-external')) problems.push(`${out.fileName} holds Vite's empty stand-in for a Node built-in (${id})`)
          }
        }
        if (problems.length) this.error(`The Android bundle still depends on Node or Electron:\n  ${[...new Set(problems)].join('\n  ')}`)
      },
    },
  ]
}

/** For tests: where things are. */
export const nodeShimPaths = { androidDir: posix(androidDir), desktopMain, replaceDir, SHIMS }
