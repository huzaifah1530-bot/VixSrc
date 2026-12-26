import { useEffect, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import type { UpdateCheckResult } from '@shared/types'
import { toast, toastError } from '@/stores/ui'
import { CopyDetailsButton } from '@/components/Media'

/** Latest-release info from the launch check; set when a newer version exists. */
export const useUpdate = create<{ result: UpdateCheckResult | null }>(() => ({ result: null }))
/** The About window (Vela menu › About Vela). */
export const useAbout = create<{ open: boolean }>(() => ({ open: false }))

/** Asks for the latest release. `quiet` keeps "you're up to date" to itself (the launch check). */
export async function checkForUpdates(quiet = false) {
  const r = await window.vela.updater.check()
  if (r.updateAvailable) { useUpdate.setState({ result: r }); return r }
  if (quiet) return r
  if (r.error) toastError({ title: 'Couldn’t check for updates', where: 'Updates', doing: 'Checking for a newer version', details: r.error })
  else toast(`Vela ${window.vela.version} is the latest version`)
  return r
}

/** Release notes, drawn from their Markdown: headings, lists, paragraphs and bold. Nothing else is interpreted. */
function ReleaseNotes({ text }: { text: string }) {
  const inline = (s: string, key: number): ReactNode[] =>
    s.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, i) =>
      part.startsWith('**') && part.endsWith('**') ? <strong key={`${key}-${i}`}>{part.slice(2, -2)}</strong> : part.replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'))
  const blocks: ReactNode[] = []
  let list: ReactNode[] = []
  let para: string[] = []
  const flush = () => {
    if (para.length) { blocks.push(<p key={`p${blocks.length}`}>{inline(para.join(' '), blocks.length)}</p>); para = [] }
    if (list.length) { blocks.push(<ul key={`u${blocks.length}`}>{list}</ul>); list = [] }
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) { flush(); continue }
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    const item = /^[-*+]\s+(.*)$/.exec(line) ?? /^\d+\.\s+(.*)$/.exec(line)
    if (heading) { flush(); blocks.push(<h4 key={`h${blocks.length}`}>{inline(heading[1], blocks.length)}</h4>) }
    else if (item) { if (para.length) flush(); list.push(<li key={list.length}>{inline(item[1], blocks.length * 100 + list.length)}</li>) }
    else { if (list.length) flush(); para.push(line) }
  }
  flush()
  return <div className="update-notes">{blocks}</div>
}

/** Shown once per launch when the releases repo has a newer version. */
export function UpdateDialog() {
  const result = useUpdate(s => s.result)
  const [progress, setProgress] = useState<number | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const dismiss = () => { useUpdate.setState({ result: null }); setFailure(null) }
  useEffect(() => window.vela.on('update-download-progress', setProgress), [])
  useEffect(() => {
    if (!result) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && progress === null) dismiss() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [result, progress])
  if (!result?.updateAvailable) return null
  const releasePage = result.releaseUrl ?? 'https://github.com/huzaifah1530-bot/Vela/releases/latest'
  const install = async () => {
    setProgress(0)
    setFailure(null)
    const r = await window.vela.updater.apply(result.downloadUrl, result.releaseUrl)
    if (!r.ok) { setProgress(null); setFailure(r.error ?? 'No details') }
  }
  return (
    <div className="sheet-backdrop" onMouseDown={() => progress === null && dismiss()}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-labelledby="update-title" onMouseDown={e => e.stopPropagation()}>
        <h2 id="update-title" className="sheet-title">Vela {result.latestVersion} is available</h2>
        <p className="sheet-sub">You have {result.currentVersion}.</p>
        {result.notes && <ReleaseNotes text={result.notes} />}
        {failure && (
          <div className="form-error">
            <span>Couldn’t install the update. You can download it from the release page instead.</span>
            <CopyDetailsButton className="small quiet" report={{ title: 'Couldn’t install the update', where: 'Updates', doing: `Installing Vela ${result.latestVersion}`, details: failure }} />
          </div>
        )}
        <div className="sheet-actions">
          <button className="btn quiet" disabled={progress !== null} onClick={() => { window.vela.openExternal(releasePage); dismiss() }}>Release page</button>
          <span className="grow" />
          <button className="btn" disabled={progress !== null} onClick={dismiss}>Later</button>
          <button className="btn btn-primary" disabled={progress !== null} onClick={install}>
            {progress !== null ? `Downloading · ${Math.round(progress * 100)}%` : 'Install and restart'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Vela menu › About Vela: the version, an update check and the credits the catalogue's terms ask for. */
export function AboutDialog() {
  const open = useAbout(s => s.open)
  const [checking, setChecking] = useState(false)
  const close = () => useAbout.setState({ open: false })
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [open])
  if (!open) return null
  return (
    <div className="sheet-backdrop" onMouseDown={close}>
      <div className="sheet is-centered" role="dialog" aria-modal="true" aria-labelledby="about-title" onMouseDown={e => e.stopPropagation()}>
        <div className="about-mark" aria-hidden="true">V</div>
        <h2 id="about-title" className="sheet-title">Vela</h2>
        <p className="sheet-sub">Version {window.vela.version}</p>
        <p className="about-credit">This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
        <div className="sheet-actions">
          <button className="btn" disabled={checking} onClick={async () => { setChecking(true); try { const r = await checkForUpdates(); if (r.updateAvailable) close() } finally { setChecking(false) } }}>
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
          <button className="btn btn-primary" onClick={close}>Done</button>
        </div>
      </div>
    </div>
  )
}
