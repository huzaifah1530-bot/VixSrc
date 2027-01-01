// Stand-ins for Node and Electron features that don't exist in the Android WebView (child processes, sockets, local
// servers, windows). Importing one never fails, so a desktop module that only uses them on some paths still loads;
// calling or constructing one throws an error that names it, which ends up in the error report's details.
//
// A desktop module that needs the real thing on Android gets an Android version through host/replace/ (see
// build/nodeShims.ts), never by filling these in.

export class NotOnAndroidError extends Error {
  readonly code = 'ERR_NOT_ON_ANDROID'
  constructor(readonly feature: string) {
    super(`${feature} is not available on Android`)
    this.name = 'NotOnAndroidError'
  }
}

/**
 * A value that can be imported, passed around and read from (`screen.getPrimaryDisplay`, `BrowserWindow.fromId`),
 * and throws [NotOnAndroidError] the moment it is called or constructed. Typed `any` because it stands in for an
 * API whose types don't exist in this build.
 */
export function notOnAndroid(feature: string): any {
  const target = function () { /* never runs */ }
  return new Proxy(target, {
    apply() { throw new NotOnAndroidError(feature) },
    construct() { throw new NotOnAndroidError(feature) },
    get(_t, prop) {
      // Not a promise, not a primitive: `await x`, template strings and console.log stay harmless.
      if (prop === 'then') return undefined
      if (prop === Symbol.toPrimitive) return () => `[${feature}: not on Android]`
      if (prop === 'toString' || prop === Symbol.toStringTag) return () => `[${feature}: not on Android]`
      if (typeof prop === 'symbol') return undefined
      return notOnAndroid(`${feature}.${prop}`)
    },
    set() { throw new NotOnAndroidError(feature) },
  })
}

/** A module where every export is unavailable: `node:child_process`, `node:http`, `node:https`, `node:net`. */
export function unavailableModule<const K extends string>(module: string, names: readonly K[]): Record<K, any> {
    const out = {} as Record<K, any>
  for (const name of names) out[name] = notOnAndroid(`${module}.${name}`)
  return out
}
