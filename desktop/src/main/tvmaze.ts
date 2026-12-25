// TVmaze episode release dates (see shared/released.ts for why). Main process so requests carry a real User-Agent and
// stay out of the renderer's CORS rules. Resolves to null on any failure or an unknown show: the dates are only a
// refinement, so the app carries on with TMDB's.
import type { ScheduleEpisode } from '@shared/released'

const UA = 'Vela (+https://github.com/huzaifah1530-bot/Vela)'
const API = 'https://api.tvmaze.com'
/** An episode out today shows up the day it does, so a hit is kept only briefly. */
const HIT_TTL = 10 * 60_000
/** "TVmaze doesn't have this show" is worth remembering longer than a failure, which is retried at once. */
const MISS_TTL = 60 * 60_000

interface Entry { at: number; ttl: number; value: ScheduleEpisode[] | null }
const cache = new Map<string, Entry>()
const inflight = new Map<string, Promise<ScheduleEpisode[] | null>>()

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(6_000) })
  return { status: res.status, body: await res.json().catch(() => null) }
}

async function load(imdbId: string): Promise<{ value: ScheduleEpisode[] | null; ttl: number } | null> {
  const show = await getJson(`${API}/lookup/shows?imdb=${imdbId}`)
  if (show.status === 404) return { value: null, ttl: MISS_TTL }
  const id = (show.body as { id?: unknown } | null)?.id
  if (show.status !== 200 || typeof id !== 'number' || !Number.isInteger(id)) return null
  // Regular episodes only: TVmaze leaves specials out unless asked.
  const eps = await getJson(`${API}/shows/${id}/episodes`)
  if (eps.status !== 200 || !Array.isArray(eps.body)) return null
  const list: ScheduleEpisode[] = []
  for (const x of eps.body as { season?: unknown; number?: unknown; airdate?: unknown }[]) {
    if (Number.isInteger(x?.season) && Number.isInteger(x?.number) && typeof x?.airdate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.airdate)) {
      list.push({ season: x.season as number, number: x.number as number, airdate: x.airdate })
    }
  }
  return { value: list.length ? list : null, ttl: list.length ? HIT_TTL : MISS_TTL }
}

export function tvmazeEpisodes(imdbId: unknown): Promise<ScheduleEpisode[] | null> {
  if (typeof imdbId !== 'string' || !/^tt\d{5,10}$/.test(imdbId)) return Promise.resolve(null)
  const hit = cache.get(imdbId)
  if (hit && Date.now() - hit.at < hit.ttl) return Promise.resolve(hit.value)
  const pending = inflight.get(imdbId)
  if (pending) return pending
  const p = load(imdbId)
    .then(r => {
      if (!r) return null
      cache.set(imdbId, { at: Date.now(), ttl: r.ttl, value: r.value })
      if (cache.size > 200) cache.delete(cache.keys().next().value!)
      return r.value
    })
    .catch(() => null)
    .finally(() => inflight.delete(imdbId))
  inflight.set(imdbId, p)
  return p
}
