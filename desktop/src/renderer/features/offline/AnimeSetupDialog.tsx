// Download for anime: the anime sites only stream, so the episode's stream is saved (segment by segment, in the
// background) with its own subtitle tracks. Choose the episode, Sub or Dub, and the quality.
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { AnimeDetails, AnimeEpisode, AnimeServer, MediaItem, ResolvedStream } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx, sourceName } from '@/lib/format'
import { toast } from '@/stores/ui'
import { titleKeyOf, useOffline } from '@/stores/offline'
import { Group, Sheet } from './common'
import { Segmented } from '@/components/Chrome'
import { CopyDetailsButton } from '@/components/Media'
import { errorText, itemLine } from '@/lib/errorReport'

interface AnimeSetupState {
  open: { item: MediaItem; details: AnimeDetails; server: AnimeServer; episode: AnimeEpisode } | null
}
const useAnimeSetup = create<AnimeSetupState>(() => ({ open: null }))
export const openAnimeDownload = (item: MediaItem, details: AnimeDetails, server: AnimeServer, episode: AnimeEpisode) =>
  useAnimeSetup.setState({ open: { item, details, server, episode } })

export function AnimeSetupHost() {
  const open = useAnimeSetup(s => s.open)
  if (!open) return null
  return createPortal(<AnimeSetupDialog {...open} onClose={() => useAnimeSetup.setState({ open: null })} />, document.body)
}

const numberOf = (ep: AnimeEpisode) => Math.floor(Number(ep.number) || 0)

function AnimeSetupDialog({ item, details, server, episode: first, onClose }: { item: MediaItem; details: AnimeDetails; server: AnimeServer; episode: AnimeEpisode; onClose: () => void }) {
  const downloads = useOffline(s => s.list)
  const [episode, setEpisode] = useState(first)
  const [audio, setAudio] = useState<'Sub' | 'Dub'>(first.hasSub || !first.hasDub ? 'Sub' : 'Dub')
  const [streams, setStreams] = useState<ResolvedStream[] | null>(null)
  const [pick, setPick] = useState<string | null>(null)
  const [error, setError] = useState<{ title: string; details: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [starting, setStarting] = useState(false)
  const have = (n: number) => downloads.some(d => titleKeyOf(d.title) === titleKeyOf(item) && d.episode?.episode === n && d.state !== 'failed')

  useEffect(() => {
    let live = true
    setStreams(null); setPick(null); setError(null)
    window.vela.anime.streams(server.base, episode.ids)
      .then(found => { if (live) setStreams(found) })
      .catch(err => { if (live) setError({ title: 'Couldn’t find this episode’s stream', details: errorText(err) }) })
    return () => { live = false }
  }, [server.base, episode.ids, attempt])

  const shown = useMemo(() => (streams ?? []).filter(s => !s.audio || s.audio === audio), [streams, audio])
  useEffect(() => { if (shown.length && !shown.some(s => s.id === pick)) setPick(shown[0].id) }, [shown, pick])
  const chosen = shown.find(s => s.id === pick)
  const n = numberOf(episode)

  const begin = async () => {
    if (!chosen) return
    setStarting(true); setError(null)
    try {
      await window.vela.offline.startStream({
        title: {
          tmdbId: item.tmdbId, type: 'tv', title: item.title, description: details.description || item.description, year: item.year,
          posterPath: item.posterPath ?? details.show.posterURL, backdropPath: item.backdropPath ?? details.show.posterURL, genres: details.show.kind, imdbId: ''
        },
        episode: { season: 1, episode: n, name: episode.title === `Episode ${episode.number}` ? '' : episode.title, overview: '' },
        recipe: { kind: 'anime', server: server.name, base: server.base, episodeIds: episode.ids, ...(chosen.audio ? { audio: chosen.audio } : {}), ...(chosen.quality ? { quality: chosen.quality } : {}) },
        name: chosen.name,
        subtitles: chosen.subtitles.map(s => ({ label: s.label, url: s.url }))
      })
      toast(`Downloading ${item.title} · Episode ${episode.number}`)
      onClose()
    } catch (err) {
      setError({ title: 'Couldn’t start the download', details: errorText(err) })
      setStarting(false)
    }
  }

  return (
    <Sheet title="Download" label={`Download ${item.title}`} art={item.posterPath || details.show.posterURL} onClose={onClose}
      subtitle={<>{item.title}<span className="muted"> · Episode {episode.number}</span></>}
      footer={<>
        <span className="grow" />
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!chosen || starting || have(n)} onClick={begin}>
          <Icon name="download" size={14} stroke={2.2} />{starting ? 'Starting…' : have(n) ? 'Already downloaded' : 'Download'}
        </button>
      </>}>
      <p className="dl-intro">Saved on this computer to watch without a connection, with the episode’s captions.</p>
      <Group title="Episode">
        <div className="form-row">
          <div>Episode</div>
          <div className="form-control">
            <select className="text-input dl-episode-select" aria-label="Episode" value={episode.ids} onChange={e => { const next = details.episodes.find(x => x.ids === e.target.value); if (next) setEpisode(next) }}>
              {details.episodes.map(x => <option key={x.ids} value={x.ids}>{x.number}. {x.title}{have(numberOf(x)) ? ' · Downloaded' : ''}</option>)}
            </select>
          </div>
        </div>
        <div className="form-row">
          <div>Sound</div>
          <div className="form-control">
            <Segmented<'Sub' | 'Dub'> label="Sound" small value={audio} onChange={setAudio} options={[
              { value: 'Sub', label: 'Subtitled', disabled: !episode.hasSub && episode.hasDub },
              { value: 'Dub', label: 'Dubbed', disabled: !episode.hasDub }
            ]} />
          </div>
        </div>
      </Group>
      {error ? (
        <Group>
          <div className="form-row is-stacked">
            <div className="form-error">{error.title}</div>
            <div className="form-hint">Try again, or choose another episode.</div>
            <div className="form-control">
              <button className="btn small" onClick={() => setAttempt(a => a + 1)}>Try again</button>
              <CopyDetailsButton className="small quiet" report={{ title: error.title, where: 'Download', doing: 'Getting an anime download ready', item: itemLine(item, null, n), server: server.name, details: error.details }} />
            </div>
          </div>
        </Group>
      ) : streams === null ? (
        <Group><div className="form-row dl-wait"><div className="spinner small" />Finding the stream…</div></Group>
      ) : !shown.length ? (
        <Group><div className="form-row quiet">{server.name} has no {audio === 'Sub' ? 'subtitled' : 'dubbed'} version of this episode.</div></Group>
      ) : (
        <Group title="Quality">
          <div className="dl-files" role="radiogroup" aria-label="Quality">
            {shown.map(s => (
              <button key={s.id} role="radio" aria-checked={s.id === pick} className={cx('choice-row dl-file is-compact', s.id === pick && 'is-selected')} onClick={() => setPick(s.id)}>
                <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">{s.quality ?? sourceName(s.name)}</span>
                {s.subtitles.length ? <span className="quiet">{s.subtitles.length} caption track{s.subtitles.length === 1 ? '' : 's'}</span> : null}
              </button>
            ))}
          </div>
        </Group>
      )}
    </Sheet>
  )
}
