// Download: choose a file for a movie, or for a season (each episode then gets the closest file to it), and hand
// it to Real-Debrid. Laid out like Show / Movie Settings: the title at the top, then the choices. Desktop
// counterpart of iOS's DownloadSheet.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { DownloadCandidate, DownloadInfo, MediaItem } from '@shared/types'
import { sourceSimilarity } from '@shared/sourceMatch'
import { serverKey } from '@shared/sync'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { imageUrl, runtimeMinutes, tmdb, type TvEpisode } from '@/lib/tmdb'
import { airedEpisodesBy, airedSeasonsBy } from '@shared/released'
import { tvSchedule } from '@/lib/schedule'
import { TORRENTIO_BASE, useSettings } from '@/stores/settings'
import { toast } from '@/stores/ui'
import { SourceLabel } from '../player/sourceMenu'
import { availability, mbpsOf, openDownloadsPane, rememberDownload } from './downloads'

interface DialogState {
  item: MediaItem | null
  season: number | null
  episode: number | null
  open: (item: MediaItem, at?: { season: number; episode: number } | null) => void
  close: () => void
}
export const useDownloadDialog = create<DialogState>(set => ({
  item: null, season: null, episode: null,
  open: (item, at) => set({ item, season: at?.season ?? null, episode: at?.episode ?? null }),
  close: () => set({ item: null })
}))
export const openDownload = (item: MediaItem, at?: { season: number; episode: number } | null) => useDownloadDialog.getState().open(item, at)

export function DownloadHost() {
  const { item, season, episode, close } = useDownloadDialog()
  if (!item) return null
  return createPortal(<DownloadDialog key={`${item.type}:${item.tmdbId}`} item={item} startSeason={season} startEpisode={episode} onClose={close} />, document.body)
}

/** `ready`: Real-Debrid already has a file for the episode, so there's nothing to download for it. */
type Match = 'pack' | 'group' | 'closest' | 'different' | 'ready' | 'none'
interface EpisodePlan { number: number; name: string; runtime?: number | null; options: DownloadCandidate[]; choice: DownloadCandidate | null; match: Match; skipped: boolean }

const MATCH: Record<Match, { text: string; tone: string }> = {
  pack: { text: 'Same file', tone: 'ok' },
  group: { text: 'Same release', tone: 'ok' },
  closest: { text: 'Closest match', tone: 'warn' },
  different: { text: 'Different release', tone: 'warn' },
  ready: { text: 'Already on Real-Debrid', tone: 'muted' },
  none: { text: 'Not found', tone: 'bad' }
}

/**
 * The file in `options` most like `picked`: the same torrent first (a season pack), then the same release group,
 * resolution, source and codec. Files nobody shares are only picked when there's nothing else.
 */
function closest(all: DownloadCandidate[], picked: DownloadCandidate, blocked: Set<string> = new Set()): { choice: DownloadCandidate | null; match: Match } {
  // Files Real-Debrid already has play at once: they're never downloaded again. Ones it blocks never arrive.
  const options = all.filter(o => !o.cached && !blocked.has(o.hash))
  if (!options.length) return { choice: null, match: all.length ? 'ready' : 'none' }
  const pack = blocked.has(picked.hash) ? undefined : options.find(o => o.hash === picked.hash)
  if (pack) return { choice: pack, match: 'pack' }
  const pref = { server: '', name: picked.name, release: picked.release }
  let best = 0, bestScore = -Infinity
  options.forEach((o, i) => {
    const score = sourceSimilarity(o, pref) - (!o.cached && o.seeders === 0 ? 500 : 0)
    if (score > bestScore) { best = i; bestScore = score }
  })
  return { choice: options[best], match: bestScore >= 100 ? 'group' : bestScore > 0 ? 'closest' : 'different' }
}

function Group({ title, footer, children }: { title?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="form-group">
      {title && <h3 className="form-title">{title}</h3>}
      <div className="form-box">{children}</div>
      {footer && <p className="form-footer">{footer}</p>}
    </section>
  )
}

function Availability({ c, blocked }: { c: DownloadCandidate; blocked?: boolean }) {
  if (blocked) return <span className="dl-avail is-bad">Blocked by Real-Debrid</span>
  const a = availability(c)
  return <span className={cx('dl-avail', `is-${a.tone}`)}>{a.text}</span>
}

function DownloadDialog({ item, startSeason, startEpisode, onClose }: { item: MediaItem; startSeason: number | null; startEpisode: number | null; onClose: () => void }) {
  const isTV = item.type === 'tv'
  const [seasons, setSeasons] = useState<number[]>([])
  const [season, setSeason] = useState<number | null>(startSeason)
  const [episodes, setEpisodes] = useState<TvEpisode[]>([])
  const [reference, setReference] = useState<number | null>(null)
  const [candidates, setCandidates] = useState<DownloadCandidate[]>([])
  const [chosen, setChosen] = useState<DownloadCandidate | null>(null)
  const [plan, setPlan] = useState<EpisodePlan[]>([])
  const [loading, setLoading] = useState(true)
  const [matching, setMatching] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [startError, setStartError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  /** Torrents Real-Debrid refused (its filename filter, HTTP 451): greyed out like cached ones. */
  const [blocked, setBlocked] = useState<Set<string>>(new Set())
  const unavailable = (c: DownloadCandidate) => c.cached || blocked.has(c.hash)
  const imdb = useRef<string | null>(null)
  const usual = useRef<number | null>(null)
  const cache = useRef(new Map<string, DownloadCandidate[]>())
  const gen = useRef(0)

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])

  const candidatesFor = async (s: number | null, e: number | null) => {
    const key = `${s ?? ''}:${e ?? ''}`
    const hit = cache.current.get(key)
    if (hit) return hit
    const found = isTV && s !== null && e !== null
      ? await window.vela.torrentio.downloadCandidates(imdb.current!, s, e)
      : await window.vela.torrentio.downloadCandidates(imdb.current!)
    cache.current.set(key, found)
    return found
  }

  // The season's episodes and the files for one of them (the one on screen, else the first).
  useEffect(() => {
    const g = ++gen.current
    setLoading(true); setError(null); setCandidates([]); setChosen(null); setPlan([])
    ;(async () => {
      try {
        if (!imdb.current) {
          const ids = await tmdb<{ imdb_id?: string | null }>(`/${item.type}/${item.tmdbId}/external_ids`)
          if (!ids?.imdb_id) throw new Error('TMDB has no IMDb id for this title, which Torrentio needs.')
          imdb.current = ids.imdb_id
        }
        if (usual.current === null) usual.current = await runtimeMinutes(item, null)
        let ref: number | null = null
        let numbers: number[] = []
        if (isTV) {
          // The same release dates the show's page uses (TVmaze's, else TMDB's).
          const schedule = await tvSchedule(item.tmdbId, imdb.current)
          let list = seasons
          if (!list.length) {
            const show = await tmdb<{ seasons?: { season_number: number; episode_count: number; air_date?: string | null }[]; last_episode_to_air?: { season_number: number; episode_number: number } | null }>(`/tv/${item.tmdbId}`)
            list = airedSeasonsBy(show?.seasons ?? [], show?.last_episode_to_air, schedule).filter(x => x.season_number > 0 && x.episode_count > 0).map(x => x.season_number)
            if (g !== gen.current) return
            setSeasons(list)
          }
          const s = season ?? list[0]
          if (s === undefined) throw new Error('This show has no seasons to download.')
          if (season === null) { setSeason(s); return }
          const eps = airedEpisodesBy((await tmdb<{ episodes?: TvEpisode[] }>(`/tv/${item.tmdbId}/season/${s}`))?.episodes ?? [], schedule)
            .sort((a, b) => a.episode_number - b.episode_number)
          if (g !== gen.current) return
          if (!eps.length) throw new Error(`TMDB lists no episodes for season ${s}.`)
          setEpisodes(eps)
          numbers = eps.map(x => x.episode_number)
          ref = s === startSeason && startEpisode !== null && eps.some(x => x.episode_number === startEpisode) ? startEpisode : eps[0].episode_number
        }
        let found = await candidatesFor(isTV ? season : null, ref)
        if (g !== gen.current) return
        // A season: if Real-Debrid already has everything for that episode, list the next one that still has
        // something to download.
        if (isTV && ref !== null && found.every(c => c.cached)) {
          for (const n of [...numbers.filter(x => x > ref!), ...numbers.filter(x => x < ref!)]) {
            const next = await candidatesFor(season, n).catch(() => [] as DownloadCandidate[])
            if (g !== gen.current) return
            if (next.some(c => !c.cached)) { ref = n; found = next; break }
          }
        }
        setReference(ref)
        setCandidates(found)
        setLoading(false)
        if (!found.length) { setError(`Torrentio found no files for this${isTV ? ' episode' : ''}. Try another season, or later.`); return }
        const downloadable = found.filter(c => !c.cached)
        if (!downloadable.length) {
          setError(isTV
            ? `Real-Debrid already has every file Torrentio found for season ${season}, so there’s nothing to download. Play it, or pick another season.`
            : 'Real-Debrid already has every file Torrentio found for this, so there’s nothing to download. Play it instead.')
          return
        }
        // First pick: the closest to what was watched before, else the file most people are sharing.
        const pref = useSettings.getState().sourcePrefs?.[`${item.type}:${item.tmdbId}`]
        let start: DownloadCandidate | undefined
        if (pref && pref.server === serverKey(TORRENTIO_BASE)) {
          let bestScore = 0
          for (const c of downloadable) { const sc = sourceSimilarity(c, pref); if (sc > bestScore) { bestScore = sc; start = c } }
        }
        setChosen(start ?? downloadable.find(c => (c.seeders ?? 0) > 0) ?? downloadable[0])
      } catch (err) {
        if (g !== gen.current) return
        setLoading(false)
        setError((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, attempt])

  // A season: every other episode gets the file closest to the one picked.
  useEffect(() => {
    if (!isTV || !chosen || season === null || !episodes.length) return
    const g = gen.current
    setMatching(true)
    ;(async () => {
      const lists = new Map<number, DownloadCandidate[]>()
      const queue = episodes.map(e => e.episode_number)
      // A few at a time: Torrentio answers each in a second or two.
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
          lists.set(n, await candidatesFor(season, n).catch(() => []))
        }
      }))
      if (g !== gen.current) return
      setPlan(episodes.map(e => {
        const options = lists.get(e.episode_number) ?? []
        const best = e.episode_number === reference ? { choice: chosen, match: 'pack' as Match } : closest(options, chosen)
        return { number: e.episode_number, name: e.name, runtime: e.runtime, options, choice: best.choice, match: best.match, skipped: false }
      }))
      setMatching(false)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen])

  const runtimeOf = (episode: number | null) => (episode !== null ? episodes.find(e => e.episode_number === episode)?.runtime : null) ?? usual.current
  const planned = plan.filter(p => !p.skipped && p.choice)

  const start = async () => {
    if (!chosen) return
    // One torrent can hold several episodes (a season pack): add it once, with all of their files.
    const groups = new Map<string, { names: string[]; episodes: number[]; source: DownloadCandidate }>()
    if (isTV) {
      for (const p of planned) {
        const g = groups.get(p.choice!.hash) ?? { names: [], episodes: [], source: p.choice! }
        g.names.push(p.choice!.filename); g.episodes.push(p.number)
        groups.set(p.choice!.hash, g)
      }
    } else {
      groups.set(chosen.hash, { names: [chosen.filename], episodes: [], source: chosen })
    }
    if (!groups.size) return
    setStarting(true); setStartError(null)
    try {
      const { started, blocked: refused, error: failed } = await window.vela.debrid.startDownloads([...groups].map(([hash, g]) => ({ hash, filenames: g.names })))
      for (const hash of started) {
        const g = groups.get(hash)!
        const info: DownloadInfo = {
          type: item.type, tmdbId: item.tmdbId, title: item.title, poster: item.posterPath ?? '', name: g.source.name,
          ...(isTV && season !== null ? { season, episodes: g.episodes.sort((a, b) => a - b) } : {})
        }
        rememberDownload(hash, info)
      }
      if (failed) { setStartError(failed); setStarting(false); return }
      if (refused.length) {
        // Grey those out and move their episodes to the next closest file, so the viewer can try again.
        const nowBlocked = new Set([...blocked, ...refused])
        setBlocked(nowBlocked)
        const startedSet = new Set(started)
        const blockedEpisodes = isTV ? planned.filter(p => refused.includes(p.choice!.hash)).length : 1
        if (isTV) {
          setPlan(list => list.map(p => {
            // Episodes that started are done: leave them out of a second try.
            if (p.choice && startedSet.has(p.choice.hash)) return { ...p, skipped: true }
            if (!p.choice || !nowBlocked.has(p.choice.hash)) return p
            const best = closest(p.options, chosen, nowBlocked)
            return { ...p, choice: best.choice, match: best.match }
          }))
        }
        if (chosen && nowBlocked.has(chosen.hash) && !isTV) setChosen(candidates.find(c => !c.cached && !nowBlocked.has(c.hash)) ?? null)
        setStartError(`Real-Debrid blocks ${blockedEpisodes === 1 ? 'that file' : `the file for ${blockedEpisodes} episodes`} (its copyright filter), so it can’t be downloaded.${started.length ? ` ${started.length} other torrent${started.length === 1 ? '' : 's'} started.` : ''} ${isTV ? 'Those episodes now have the next closest file: check them and try again.' : 'Pick another file.'}`)
        setStarting(false)
        return
      }
      // Remembered like a played file, so the next season starts from the same release.
      const prefs = { ...useSettings.getState().sourcePrefs }
      prefs[`${item.type}:${item.tmdbId}`] = { server: serverKey(TORRENTIO_BASE), name: chosen.name, release: chosen.release.slice(0, 1000) }
      useSettings.getState().set({ sourcePrefs: prefs })
      toast(`${item.title} added to Downloads`)
      onClose()
      openDownloadsPane()
    } catch (err) {
      setStartError((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      setStarting(false)
    }
  }

  const startTitle = !isTV ? 'Download' : `Download Season ${season ?? ''} · ${planned.length} episode${planned.length === 1 ? '' : 's'}`

  return (
    <div className="sheet-backdrop" onMouseDown={onClose}>
      <div className="sheet sheet-wide glass-strong dl-sheet" role="dialog" aria-modal="true" aria-label={`Download ${item.title}`} onMouseDown={e => e.stopPropagation()}>
        <header className="ts-head">
          {item.posterPath ? <img className="ts-poster" src={imageUrl(item.posterPath, 'w185')} alt="" /> : <div className="ts-poster" />}
          <div className="grow">
            <h2 className="sheet-title ts-title">Download</h2>
            <div className="ts-subtitle clamp-1">{item.title}</div>
            <p className="form-hint">{isTV
              ? 'Pick a file for one episode and every episode of the season gets the closest match. Real-Debrid downloads them for you.'
              : 'Pick a file and Real-Debrid downloads it for you. It plays here like any other file once it’s ready.'}</p>
          </div>
          <button className="tb-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={14} /></button>
        </header>

        <div className="ts-body">
          {isTV && seasons.length > 1 && (
            <Group>
              <div className="form-row">
                <div>Season</div>
                <div className="form-control">
                  <select className="text-input" aria-label="Season" value={season ?? ''} onChange={e => setSeason(Number(e.target.value))}>
                    {seasons.map(n => <option key={n} value={n}>Season {n}</option>)}
                  </select>
                </div>
              </div>
            </Group>
          )}

          {loading ? (
            <Group><div className="form-row dl-wait"><div className="spinner small" />Finding files…</div></Group>
          ) : error ? (
            <Group>
              <div className="form-row"><div className="dl-error">{error}</div><div className="form-control"><button className="btn small" onClick={() => setAttempt(a => a + 1)}>Try again</button></div></div>
            </Group>
          ) : (
            <Group
              title={isTV && season !== null && reference !== null ? `Files for S${season} · E${reference}` : 'Files'}
              footer="Mbps is the file’s average bitrate, worked out from its size and TMDB’s runtime. Files with more seeders arrive sooner. Greyed-out files are already on Real-Debrid and play straight away, so they can’t be downloaded again.">
              <div className="dl-files" role="listbox" aria-label="Files">
                {candidates.map(c => (
                  <button key={`${c.hash}:${c.filename}`} role="option" aria-selected={c === chosen} aria-disabled={unavailable(c)} disabled={unavailable(c)}
                    title={c.cached ? 'Real-Debrid already has this file: it plays straight away from the Torrentio server.'
                      : blocked.has(c.hash) ? 'Real-Debrid’s copyright filter blocks this file.' : undefined}
                    className={cx('choice-row dl-file', c === chosen && 'is-selected', unavailable(c) && 'is-cached')} onClick={() => { setStartError(null); setChosen(c) }}>
                    <span className="menu-check">{c === chosen && <Icon name="check" size={12} stroke={2.6} />}</span>
                    <span className="dl-file-text">
                      <SourceLabel name={c.name} mbps={mbpsOf(c.sizeBytes, runtimeOf(reference))} />
                      <Availability c={c} blocked={blocked.has(c.hash)} />
                    </span>
                  </button>
                ))}
              </div>
            </Group>
          )}

          {isTV && chosen && !loading && !error && (
            <Group title={`Season ${season} episodes`} footer="Check each one before downloading. Untick an episode to leave it out, or choose another file for it.">
              {matching ? (
                <div className="form-row dl-wait"><div className="spinner small" />Finding the closest file for each episode…</div>
              ) : plan.map(p => (
                <div key={p.number} className={cx('form-row is-stacked dl-episode', p.skipped && 'is-skipped')}>
                  <div className="dl-episode-head">
                    <input type="checkbox" aria-label={`Download episode ${p.number}`} checked={!p.skipped && !!p.choice} disabled={!p.choice}
                      onChange={() => setPlan(list => list.map(x => (x.number === p.number ? { ...x, skipped: !x.skipped } : x)))} />
                    <span className="dl-episode-num">E{p.number}</span>
                    <span className="grow clamp-1">{p.name}</span>
                    <span className={cx('segment-note', p.skipped ? 'muted' : MATCH[p.match].tone)}>{p.skipped ? 'Left out' : MATCH[p.match].text}</span>
                  </div>
                  {p.choice && !p.skipped && (
                    <select className="text-input dl-episode-file" aria-label={`File for episode ${p.number}`} value={p.options.indexOf(p.choice)}
                      onChange={e => {
                        const pick = p.options[Number(e.target.value)]
                        if (!pick || unavailable(pick) || !chosen) return
                        const m = closest([pick], chosen).match
                        setPlan(list => list.map(x => (x.number === p.number ? { ...x, choice: pick, match: m } : x)))
                      }}>
                      {p.options.map((o, i) => {
                        const mbps = mbpsOf(o.sizeBytes, p.runtime ?? usual.current)
                        // Files Real-Debrid already has are listed (so it's clear they exist) but can't be chosen.
                        return <option key={i} value={i} disabled={unavailable(o)}>{o.name}{mbps ? ` · ${mbps < 10 ? mbps.toFixed(1) : Math.round(mbps)} Mbps` : ''} · {blocked.has(o.hash) ? 'Blocked by Real-Debrid' : availability(o).text}</option>
                      })}
                    </select>
                  )}
                </div>
              ))}
            </Group>
          )}
        </div>

        {chosen && !loading && !error && (
          <footer className="dl-foot">
            {startError && <span className="dl-error grow">{startError}</span>}
            {!startError && <span className="grow" />}
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn btn-primary" disabled={starting || matching || (isTV && !planned.length)} onClick={start}>
              <Icon name="download" size={14} stroke={2.2} />{starting ? 'Adding to Real-Debrid…' : startTitle}
            </button>
          </footer>
        )}
      </div>
    </div>
  )
}
