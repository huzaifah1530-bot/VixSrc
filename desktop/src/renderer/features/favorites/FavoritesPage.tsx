import type { MediaItem } from '@shared/types'
import { EmptyState, Grid } from '@/components/Media'
import { isAnimeCatalog } from '@/lib/tmdb'
import { useLibrary } from '@/stores/library'
import { useSettings } from '@/stores/settings'
import { useNav, useSearch } from '@/stores/ui'
import { quickPlay } from '../details/actions'

export function FavoritesPage() {
  const favorites = useLibrary(s => s.favorites)
  const animeEnabled = useSettings(s => s.animeEnabled)
  const rawQuery = useSearch(s => s.query.trim())
  const query = rawQuery.toLowerCase()
  const push = useNav(s => s.push)
  const open = (i: MediaItem) => push(isAnimeCatalog(i) ? { name: 'anime-details', item: i } : { name: 'details', item: i })
  const visible = favorites.filter(f => (animeEnabled || !isAnimeCatalog(f)) && (!query || f.title.toLowerCase().includes(query)))
  const sections = [
    { title: 'Movies', items: visible.filter(i => i.type === 'movie') },
    { title: 'TV shows', items: visible.filter(i => i.type === 'tv' && !isAnimeCatalog(i)) },
    { title: 'Anime', items: visible.filter(isAnimeCatalog) }
  ].filter(s => s.items.length)
  return (
    <div className="page">
      <div className="page-head"><h2 className="page-title">Favourites</h2></div>
      {sections.length === 0
        ? query
          ? <EmptyState icon="search" title={`No favourites match “${rawQuery}”`} />
          : <EmptyState icon="heart" title="No favourites yet" message="Select the heart on any title to keep it here." />
        : sections.map(s => (
          <section key={s.title} className="fav-section">
            <h3 className="section-title">{s.title} <span className="quiet">{s.items.length}</span></h3>
            <Grid items={s.items} onOpen={open} onPlay={i => (isAnimeCatalog(i) ? open(i) : quickPlay(i))} />
          </section>
        ))}
    </div>
  )
}
