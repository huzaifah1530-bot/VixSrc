import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import type { MediaItem, MediaRow } from '@shared/types'
import { EmptyState, ErrorCard, Grid, Row, SkeletonGrid, SkeletonRows } from '@/components/Media'
import { Hero, HERO_COUNT } from './Hero'
import { loadHomeRows, loadRecommended, searchTmdb } from '@/lib/tmdb'
import { watchedTitles } from '@shared/recommended'
import { homeRecents, useLibrary } from '@/stores/library'
import { useSettings } from '@/stores/settings'
import { useNav, useRefresh, useSearch } from '@/stores/ui'
import { quickPlay } from '../details/actions'
import { errorText } from '@/lib/errorReport'

interface CatalogState { rows: MediaRow[]; loading: boolean; error: string | null; loadedFor: string | null; load: (force?: boolean) => Promise<void> }
export const useCatalog = create<CatalogState>((set, get) => ({
  rows: [], loading: false, error: null, loadedFor: null,
  load: async force => {
    const { credential, animeEnabled } = useSettings.getState()
    const sig = `${credential}|${animeEnabled}`
    if (!force && (get().loading || get().loadedFor === sig)) return
    set({ loading: true, error: null })
    try {
      set({ rows: await loadHomeRows(animeEnabled), loading: false, loadedFor: sig })
    } catch (err) {
      set({ loading: false, error: errorText(err) || 'No details' })
    }
  }
}))

export function useDebouncedSearch(query: string, run: (q: string) => Promise<MediaItem[]>, onDone: (q: string, n: number) => void) {
  const [results, setResults] = useState<MediaItem[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setResults([]); setBusy(false); setError(null); return }
    setBusy(true)
    setError(null)
    let live = true
    const t = setTimeout(async () => {
      try {
        const r = await run(q)
        if (live) { setResults(r); onDone(q, r.length) }
      } catch (err) { if (live) { setResults([]); setError(errorText(err) || 'No details') } }
      if (live) setBusy(false)
    }, 450)
    return () => { live = false; clearTimeout(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, attempt])
  return { results, busy, error, retry: () => setAttempt(a => a + 1) }
}

/** The "Recommended for you" row. It is worked out again when what was watched or saved changes, never on every screen draw. */
function useRecommended(rows: MediaRow[]): MediaItem[] {
  const recents = useLibrary(s => s.recents)
  const favorites = useLibrary(s => s.favorites)
  const progress = useLibrary(s => s.watchProgress)
  const animeEnabled = useSettings(s => s.animeEnabled)
  const [items, setItems] = useState<MediaItem[]>([])
  // Trending is the first row: it fills the gaps when there aren't ten recommendations.
  const fallback = rows[0]?.items ?? []
  const records = progress.map(p => ({ id: p.id, position: p.position, duration: p.duration, completed: p.completed, at: Date.parse(p.lastWatchedAt) }))
  const signature = [homeRecents(recents).map(i => i.type + i.tmdbId).join(','), favorites.map(i => i.type + i.tmdbId).join(','), watchedTitles(records).map(w => w.key + ':' + w.strength.toFixed(2)).join(','), animeEnabled, fallback.length].join('|')
  useEffect(() => {
    let live = true
    loadRecommended({ recents: homeRecents(recents), favorites, progress: records, fallback, hideAnime: animeEnabled })
      .then(r => { if (live) setItems(r) }).catch(() => { if (live) setItems([]) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])
  return items
}

export function HomePage() {
  const { rows, loading, error, load } = useCatalog()
  const recommended = useRecommended(rows)
  const filter = useSettings(s => s.contentFilter)
  const animeEnabled = useSettings(s => s.animeEnabled)
  const credential = useSettings(s => s.credential)
  const recents = useLibrary(s => s.recents)
  const addSearch = useLibrary(s => s.addSearch)
  const query = useSearch(s => s.query)
  const push = useNav(s => s.push)
  const refresh = useRefresh(s => s.token)
  useEffect(() => { load() }, [load, credential, animeEnabled])
  useEffect(() => { if (refresh) load(true) }, [refresh, load])
  const search = useDebouncedSearch(query, q => searchTmdb(q, animeEnabled), (q, n) => { if (n) addSearch(q) })
  const open = (item: MediaItem) => push({ name: 'details', item })
  const shown = useMemo(() => {
    const cw = homeRecents(recents).filter(i => !animeEnabled || !i.anime)
    const cwRow = cw.length ? [{ title: 'Continue watching', subtitle: '', items: cw }] : []
    const recRow = recommended.length ? [{ title: 'Recommended for you', subtitle: '', items: recommended }] : []
    const all = [...cwRow, ...recRow, ...rows]
    if (filter === 'all') return all
    return all.map(r => ({ ...r, items: r.items.filter(i => i.type === filter) })).filter(r => r.items.length)
  }, [rows, recents, recommended, filter, animeEnabled])
  const featured = useMemo(() => (rows[0]?.items ?? []).filter(i => i.backdropPath && (filter === 'all' || i.type === filter)).slice(0, HERO_COUNT), [rows, filter])

  const q = query.trim()
  if (q.length >= 2) {
    return (
      <div className="page">
        <div className="page-head"><h2 className="page-title">Results for “{q}”</h2></div>
        {search.error
          ? <ErrorCard report={{ title: 'Couldn’t search right now', message: 'Check your connection, then try again.', where: 'Home › Search', doing: `Searching for “${q}”`, details: search.error }} onRetry={search.retry} />
          : search.busy && !search.results.length ? <SkeletonGrid />
            : search.results.length ? <Grid items={search.results} onOpen={open} onPlay={quickPlay} />
              : <EmptyState icon="search" title={`No results for “${q}”`} message="Check the spelling, or try the original title." />}
      </div>
    )
  }
  return (
    <div className="page page-home">
      {error && !rows.length
        ? <ErrorCard className="page-error" report={{ title: 'Couldn’t load what’s on', message: 'Check your connection, then try again.', where: 'Home', doing: 'Loading the catalogue', details: error }} onRetry={() => load(true)} />
        : <Hero items={featured} />}
      {error && rows.length > 0 && <ErrorCard report={{ title: 'Couldn’t refresh what’s on', message: 'You’re seeing what was loaded before.', where: 'Home', doing: 'Refreshing the catalogue', details: error }} onRetry={() => load(true)} />}
      {loading && !rows.length ? <SkeletonRows /> : shown.map(r => (
        <Row key={r.title} row={r} onOpen={open} onPlay={quickPlay} showProgress={r.title === 'Continue watching'} />
      ))}
    </div>
  )
}
