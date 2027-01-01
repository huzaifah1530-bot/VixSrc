// The renderer under test, with a stand-in window.vela (PLAN-android.md, Testing).
//
// `?platform=win32` gives what the Electron app draws on Windows; `?platform=android` adds android.css, as the APK
// does. Everything else comes from the Android host's stubs, except TMDB, which the dev server answers from frozen
// fixtures (vite.config.ts) so every run sees the same titles.
import { createAndroidHost, type AndroidHost } from '../host'

const platform = new URLSearchParams(location.search).get('platform') === 'android' ? 'android' : 'win32'

async function tmdb(path: string, params?: Record<string, string | number | undefined>, credential?: string) {
  const res = await fetch('/__tmdb', { method: 'POST', body: JSON.stringify({ path, params: params ?? {}, credential: credential ?? '' }) })
  const body = await res.json() as { ok: boolean; data?: unknown; error?: string }
  if (!body.ok) throw new Error(body.error ?? 'TMDB fixture missing')
  return body.data
}

const host: AndroidHost = { ...createAndroidHost(__VELA_VERSION__), platform, tmdb }
window.vela = host

if (platform === 'android') {
  await import('@/styles/android.css')
  ;(await import('../web/touch')).installTouch()
}
await import('@/main')
