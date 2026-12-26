import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { AnimeShow, MediaItem, MediaRow } from '@shared/types'
import { Icon } from '@/components/Icon'
import { EmptyState, ErrorCard, Grid, Row, SkeletonGrid, SkeletonRows } from '@/components/Media'
import { animeRecents, useIsFavorite, useLibrary } from '@/stores/library'
import { useSettings } from '@/stores/settings'
import { toast, useNav, useRefresh, useSearch } from '@/stores/ui'
import { usePlayer } from '@/stores/player'
import { useDebouncedSearch } from '../home/HomePage'
import { cx } from '@/lib/format'
import { animeSlug } from '@/lib/tmdb'
import { errorText } from '@/lib/errorReport'
import { useAmbientImage } from '@/lib/artwork'

/** Anime-catalogue titles are stored as `kai:<slug>` MediaItems, like iOS. */
export function animeItem(show: AnimeShow, description = ''): MediaItem {
  const n = (x: number) => x.toLocaleString('en-GB')
  const total = Math.max(show.subCount ?? 0, show.dubCount ?? 0)
  const counts = [
    total ? `${n(total)} episode${total === 1 ? '' : 's'}` : '',
    show.dubCount ? (show.dubCount === total ? 'Dubbed' : `${n(show.dubCount)} dubbed`) : ''
  ].filter(Boolean)
  return {
    tmdbId: 'kai:' + show.slug,
    type: 'tv',
    title: show.title,
    description: description || show.japaneseTitle || show.title,
    posterPath: show.posterURL,
    backdropPath: show.posterURL,
    rating: null,
    year: counts.length ? counts.join(' · ') : show.kind,
    popularity: 0,
    anime: true
  }
}

const catalogBase = () => useSettings.getState().animeServers[0]?.base
const synopsisCache = new Map<string, string>()

export async function withSynopsis(item: MediaItem): Promise<MediaItem> {
  const slug = animeSlug(item), base = catalogBase()
  if (!slug || !base) return item
  if (synopsisCache.has(slug)) return { ...item, description: synopsisCache.get(slug)! }
  try {
    const d = await window.vela.anime.details(base, slug)
    if (d.description) { synopsisCache.set(slug, d.description); return { ...item, description: d.description } }
  } catch { /* keep card text */ }
  return item
}

interface AnimeCatalog { rows: MediaRow[]; loading: boolean; error: string | null; noServer: boolean; base: string | null; load: (force?: boolean) => Promise<void> }
export const useAnimeCatalog = create<AnimeCatalog>((set, get) => ({
  rows: [], loading: false, error: null, noServer: false, base: null,
  load: async force => {
    const base = catalogBase()
    if (!base) { set({ rows: [], error: null, noServer: true }); return }
    if (!force && (get().loading || get().base === base)) return
    set({ loading: true, error: null, noServer: false })
    const failures: string[] = []
    const paths = ['/most-viewed?page=1', '/filter?sort=latest-updated&page=1', '/filter?sort=score&page=1', '/filter?sort=latest-added&page=1']
    const lists = await Promise.all(paths.map(p => window.vela.anime.list(base, p).catch(err => { failures.push(`${p}: ${errorText(err)}`); return [] as AnimeShow[] })))
    const rows = [
      { title: 'Most viewed', subtitle: '', items: lists[0].map(s => animeItem(s)) },
      { title: 'New episodes', subtitle: '', items: lists[1].map(s => animeItem(s)) },
      { title: 'Top rated', subtitle: '', items: lists[2].map(s => animeItem(s)) },
      { title: 'Newly added', subtitle: '', items: lists[3].map(s => animeItem(s)) }
    ].filter(r => r.items.length)
    set({ rows, loading: false, base, error: rows.length ? null : [`Server: ${useSettings.getState().animeServers[0]?.name ?? ''} (${base})`, ...failures].join('\n') || 'Every list came back empty' })
  }
}))

export function AnimePage() {
  const { rows, loading, error, noServer, load } = useAnimeCatalog()
  const recents = useLibrary(s => s.recents)
  const addSearch = useLibrary(s => s.addSearch)
  const query = useSearch(s => s.query)
  const push = useNav(s => s.push)
  const refresh = useRefresh(s => s.token)
  const servers = useSettings(s => s.animeServers)

  useEffect(() => { load() }, [load, servers])
  useEffect(() => { if (refresh) load(true) }, [refresh, load])

  const search = useDebouncedSearch(query, async q => {
    const base = catalogBase()
    return base ? (await window.vela.anime.search(base, q)).map(s => animeItem(s)) : []
  }, (q, n) => { if (n) addSearch(q, true) })

  const open = (item: MediaItem) => push({ name: 'anime-details', item })

  const q = query.trim()
  if (q.length >= 2) {
    return (
      <div className="page">
        <div className="page-head"><h2 className="page-title">Results for “{q}”</h2></div>
        {search.error
          ? <ErrorCard report={{ title: 'Couldn’t search anime right now', message: 'Try again, or choose another anime server in Settings.', where: 'Anime › Search', doing: `Searching for “${q}”`, server: useSettings.getState().animeServers[0]?.name, details: search.error }} onRetry={search.retry} />
          : search.busy && !search.results.length ? <SkeletonGrid />
            : search.results.length ? <Grid items={search.results} onOpen={open} />
              : <EmptyState icon="search" title={`No results for “${q}”`} message="Try the English or the Japanese title." />}
      </div>
    )
  }

  if (noServer) {
    return (
      <div className="page">
        <EmptyState icon="server" title="No anime server" message="Add one in Settings › Anime to fill this section."
          action={<button className="btn" onClick={() => window.vela.window.openSettings()}>Open settings</button>} />
      </div>
    )
  }

  const cw = animeRecents(recents)
  return (
    <div className="page page-home">
      {error && !rows.length
        ? <ErrorCard className="page-error" report={{ title: 'Couldn’t load anime', message: 'Try again, or choose another anime server in Settings.', where: 'Anime', doing: 'Loading the anime lists', server: useSettings.getState().animeServers[0]?.name, details: error }} onRetry={() => load(true)} />
        : <AnimeHero items={(rows[0]?.items ?? []).slice(0, 6)} />}
      {cw.length > 0 && <Row row={{ title: 'Continue watching', subtitle: '', items: cw }} onOpen={open} showProgress />}
      {loading && !rows.length ? <SkeletonRows /> : rows.map(r => <Row key={r.title} row={r} onOpen={open} />)}
    </div>
  )
}

/**
 * Poster on the left over a blurred copy of itself (the page's ambient wash), like the iOS banner. Like Home's
 * banner, the active dot fills over ten seconds and pointing at the text or the dots holds the current title.
 */
function AnimeHero({ items }: { items: MediaItem[] }) {
  const [index, setIndex] = useState(0)
  const [held, setHeld] = useState(false)
  const [hero, setHero] = useState<MediaItem | null>(null)
  const playerOpen = usePlayer(s => s.open)
  const push = useNav(s => s.push)
  const toggle = useLibrary(s => s.toggleFavorite)
  const favorite = useIsFavorite(hero)

  useEffect(() => {
    const item = items[index % Math.max(1, items.length)]
    if (!item) { setHero(null); return }
    let live = true
    setHero(h => h ?? item)
    withSynopsis(item).then(i => live && setHero(i))
    return () => { live = false }
  }, [items, index])

  useAmbientImage(hero?.posterPath)
  const advance = () => setIndex(i => (i + 1) % Math.max(1, items.length))

  if (!hero) return <div className="hero anime-hero skeleton" aria-hidden="true" />
  return (
    <section className={cx('hero anime-hero', (held || playerOpen) && 'is-paused')} aria-label="Featured anime"
      onFocus={() => setHeld(true)} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setHeld(false) }}>
      <div className="anime-hero-body" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
        <img key={hero.tmdbId + 'p'} className="anime-hero-poster" src={hero.posterPath ?? ''} alt="" />
        <div className="hero-content" key={hero.tmdbId}>
          {hero.year && <div className="meta-line"><span>{hero.year}</span></div>}
          <h2 className="hero-title">{hero.title}</h2>
          <p className="hero-desc clamp-3">{hero.description}</p>
          <div className="hero-actions">
            <button className="btn btn-primary large" onClick={() => push({ name: 'anime-details', item: hero })}>Episodes</button>
            <button className="btn btn-icon large on-art" aria-label={favorite ? 'Remove from favourites' : 'Add to favourites'} title={favorite ? 'Remove from favourites' : 'Add to favourites'} onClick={() => toast(toggle(hero) ? 'Added to favourites' : 'Removed from favourites')}>
              <Icon name="heart" size={16} fill={favorite} />
            </button>
          </div>
        </div>
      </div>
      {items.length > 1 && (
        <div className="hero-dots" role="tablist" aria-label="Featured anime" onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
          {items.map((it, i) => (
            <button key={it.tmdbId} role="tab" aria-selected={i === index % items.length} aria-label={it.title} className={cx('dot', i === index % items.length && 'is-active')} onClick={() => setIndex(i)}>
              {i === index % items.length && <span className="dot-fill" onAnimationEnd={advance} />}
            </button>
          ))}
        </div>
      )}
    </section>
  )
}
