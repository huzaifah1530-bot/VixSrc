// TMDB requests, shared by Electron's main process and the Android host (PLAN-android.md, Part 1: logic that only
// needs HTTP lives in src/core and is given its fetch). TMDB answers with CORS headers, so the Android WebView can
// call it with its own fetch; Electron's main passes Node's.

/** Vela's own key, used when the viewer hasn't entered one in Settings. */
export const DEFAULT_TMDB_CREDENTIAL = 'ce5e1892fe2fdf9006a6b4dfabe1fea4'

export async function tmdbRequest(
  path: string,
  params: Record<string, string | number | undefined> | undefined,
  credential: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const key = (credential || DEFAULT_TMDB_CREDENTIAL).trim()
  const url = new URL('https://api.themoviedb.org/3' + path)
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
  if (!url.searchParams.has('language')) url.searchParams.set('language', 'en-GB')
  const headers: Record<string, string> = { accept: 'application/json' }
  // A v4 read token (a JWT) goes in the header; a v3 key goes in the query.
  if (key.startsWith('eyJ') || key.length > 60) headers.Authorization = 'Bearer ' + key
  else url.searchParams.set('api_key', key)
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
  const json = (await res.json().catch(() => ({}))) as { status_message?: string }
  if (!res.ok) throw new Error(`TMDB ${res.status}${json.status_message ? ' — ' + json.status_message : ''}`)
  return json
}
