// The Settings window: categories in a sidebar, one pane at a time, grouped
// rows; changes apply at once. Copy follows DESIGN.md: a label says what a
// row is, a hint only when the label leaves a real question, footers one
// short sentence at most.
import { useEffect, useRef, useState } from 'react'
import type { StreamServer } from '@shared/types'
import { StatusPill, showStatus } from '@/components/StatusPill'
import { describeSync, onSyncStatus, readSyncStatus, requestSync, syncReport, type SyncStatus } from '@/lib/syncStatus'
import { Icon, type IconName } from '@/components/Icon'
import { CopyDetailsButton, Toast } from '@/components/Media'
import { WindowControls, Segmented, useWindowFocusClass } from '@/components/Chrome'
import { CAPTION_SIZES, DEFAULT_ANIME_SERVERS, DEFAULT_SERVERS, SEEK_OPTIONS, isTorrentio, useSettings } from '@/stores/settings'
import { useLibrary } from '@/stores/library'
import { applyBackup, buildBackup, exportBackup, importBackup } from '@/lib/backup'
import type { AccountApi } from '@shared/account'
import { backupHash, hashKey, revisionKey } from '@/lib/accountBackup'
import { toast } from '@/stores/ui'
import { agoPhrase, cx, formatTime, uuid } from '@/lib/format'
import type { DebridStatus, UpdateCheckResult } from '@shared/types'
import { capDetail, capMessage } from '@shared/tunnel'
import { announceDebridChange, serverAddress, serverLabel, shownServerIndices, useDebridLink } from '@/stores/debridLink'
import { startLinkStatus, useLink } from '@/stores/link'
import { QuickResumeRows, SavedVideos } from './QuickResume'
import { ConfirmDialog, confirmAction } from '../party/ConfirmDialog'
import { errorText, type ErrorReport } from '@/lib/errorReport'

/** Another window can ask for a pane by writing it here. */
const SETTINGS_PANE_KEY = 'vela_settings_pane'
type Pane = 'account' | 'general' | 'playback' | 'appearance' | 'servers' | 'anime' | 'devices' | 'data'
/** Categories in the sidebar, grouped. */
const paneGroups: { id: Pane; label: string; icon: IconName }[][] = [
  [{ id: 'account', label: 'Account', icon: 'people' }],
  [
    { id: 'general', label: 'General', icon: 'gear' },
    { id: 'playback', label: 'Playback', icon: 'play' },
    { id: 'appearance', label: 'Appearance', icon: 'sparkles' }
  ],
  [
    { id: 'servers', label: 'Servers', icon: 'server' },
    { id: 'anime', label: 'Anime', icon: 'tv' }
  ],
  [
    { id: 'devices', label: 'Devices', icon: 'phone' },
    { id: 'data', label: 'Data', icon: 'clock' }
  ]
]
const panes = paneGroups.flat()

/** A pane another window asked for, read once and cleared. */
function takeRequestedPane(): Pane | null {
  const v = localStorage.getItem(SETTINGS_PANE_KEY)
  if (v) localStorage.removeItem(SETTINGS_PANE_KEY)
  return panes.some(p => p.id === v) ? (v as Pane) : null
}

/** `embedded`: drawn inside the main window (Android's SettingsOverlay) instead of in a window of its own. The main
 *  window then owns the document (its title, body classes, Escape) and the confirmation dialog, which would otherwise
 *  be drawn twice from one store. */
export function SettingsWindow({ embedded = false }: { embedded?: boolean } = {}) {
  const [pane, setPane] = useState<Pane>(() => takeRequestedPane() ?? 'account')
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== SETTINGS_PANE_KEY || !e.newValue) return
      const next = takeRequestedPane()
      if (next) setPane(next)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  const perf = useSettings(s => s.performanceMode)
  const ultra = useSettings(s => s.ultraPerformanceMode)
  const noMotion = useSettings(s => s.reduceAnimations)
  useWindowFocusClass()
  useEffect(() => { if (!embedded) document.title = 'Vela settings' }, [embedded])
  useEffect(() => { if (!embedded) { document.body.classList.toggle('perf', perf && !ultra); document.body.classList.toggle('ultra', ultra) } }, [embedded, perf, ultra])
  useEffect(() => { if (!embedded) document.body.classList.toggle('no-motion', noMotion) }, [embedded, noMotion])
  useEffect(() => {
    if (embedded) return // SettingsOverlay handles Escape, so the main window's shortcuts never see it
    const k = (e: KeyboardEvent) => {
      // Escape closes the window, unless a dialog or a field is taking it.
      if (e.defaultPrevented || document.querySelector('.sheet-backdrop')) return
      if (e.key === 'Escape' || (e.ctrlKey && e.key.toLowerCase() === 'w')) window.vela.window.close()
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [embedded])

  const current = panes.find(p => p.id === pane)
  return (
    <div className="prefs">
      <header className="prefs-bar">
        <WindowControls maximize={false} />
        <div className="prefs-title">Settings</div>
        {embedded && <button className="tb-btn prefs-close" aria-label="Close settings" onClick={() => window.vela.window.close()}><Icon name="close" size={16} /></button>}
      </header>
      <div className="prefs-split">
        <nav className="prefs-nav" role="tablist" aria-orientation="vertical" aria-label="Settings categories">
          {paneGroups.map((group, i) => (
            <div key={i} className="prefs-nav-group">
              {group.map(p => (
                <button key={p.id} role="tab" aria-selected={pane === p.id} className={cx('prefs-nav-item', pane === p.id && 'is-active')} onClick={() => setPane(p.id)}>
                  <Icon name={p.icon} size={16} />{p.label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <main className="prefs-body" role="tabpanel" aria-label={current?.label}>
          <div key={pane} className="prefs-pane">
            {pane !== 'playback' && <h2 className="prefs-pane-title">{current?.label}</h2>}
            {pane === 'account' && <AccountPane />}
            {pane === 'general' && <General />}
            {pane === 'playback' && <Playback />}
            {pane === 'appearance' && <Appearance />}
            {pane === 'servers' && <><Servers kind="regular" /><DebridAccounts /></>}
            {pane === 'anime' && <AnimePane />}
            {pane === 'devices' && <DevicesPane />}
            {pane === 'data' && <DataPane />}
          </div>
        </main>
      </div>
      {!embedded && <ConfirmDialog />}
      <Toast />
      <StatusPill />
    </div>
  )
}

function Group({ title, footer, children }: { title?: string; footer?: string; children: React.ReactNode }) {
  return (
    <section className="form-group">
      {title && <h3 className="form-title">{title}</h3>}
      <div className="form-box">{children}</div>
      {footer && <p className="form-footer">{footer}</p>}
    </section>
  )
}
function Field({ label, children, hint, stack }: { label: React.ReactNode; children?: React.ReactNode; hint?: React.ReactNode; stack?: boolean }) {
  return (
    <div className={cx('form-row', stack && 'is-stacked')}>
      <div className="form-label"><div>{label}</div>{hint && <div className="form-hint">{hint}</div>}</div>
      {children && <div className="form-control">{children}</div>}
    </div>
  )
}
function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className={cx('switch', checked && 'is-on')} onClick={() => onChange(!checked)}><span /></button>
}
/** An error under a group: one plain sentence and Copy details. */
function FormError({ report }: { report: ErrorReport | null }) {
  if (!report) return null
  return <div className="form-error" role="alert"><Icon name="alert" size={13} /><span>{report.message ?? report.title}</span><CopyDetailsButton report={report} className="small quiet" /></div>
}

const accountApi = (window.vela as typeof window.vela & { account: AccountApi }).account

// ── Account ───────────────────────────────────────────────────────────

/** Who you are, whether this computer is in sync, and Sync now. */
function AccountSummary({ username }: { username: string }) {
  const [status, setStatus] = useState<SyncStatus>(readSyncStatus)
  const [, tick] = useState(0)
  const finish = useRef<ReturnType<typeof showStatus> | null>(null)
  useEffect(() => onSyncStatus(s => {
    setStatus(s)
    if (s.state === 'syncing' || !finish.current) return
    finish.current({ ok: s.state === 'synced', text: s.state === 'synced' ? 'Up to date' : describeSync(s) })
    finish.current = null
  }), [])
  // Keep "Synced 3m ago" current.
  useEffect(() => { const t = setInterval(() => tick(n => n + 1), 30_000); return () => clearInterval(t) }, [])
  const syncing = status.state === 'syncing'
  return (
    <section className="account-card surface">
      <div className="account-avatar" aria-hidden="true">{username.slice(0, 1).toUpperCase()}</div>
      <div className="grow">
        <div className="account-name">{username}</div>
        <div className={cx('account-sync', `is-${status.state}`)}>
          <span className="server-dot" aria-hidden="true" />{describeSync(status)}
          {status.state === 'error' && <CopyDetailsButton report={syncReport(status)} className="small quiet" />}
        </div>
      </div>
      <button className="btn small" disabled={syncing} onClick={() => {
        finish.current = showStatus('Syncing…')
        requestSync()
      }}><Icon name="sync" size={12} />{syncing ? 'Syncing…' : 'Sync now'}</button>
    </section>
  )
}

/** What the account server's error codes mean, in plain words. */
const accountMessage = (code: string) => ({
  invalid_credentials: 'That username and PIN don’t match.',
  username_taken: 'That username is taken. Try another.',
  invalid_pin: 'Choose a 4- or 6-digit PIN that isn’t a simple sequence like 1234.',
  temporarily_locked: 'Too many tries. Wait a few minutes, then try again.',
  rate_limited: 'Too many tries. Wait a few minutes, then try again.',
  conflict: 'Your account changed on another device. Download its backup before backing up again.',
  not_found: 'This account has no backup from a computer yet.',
  unauthorized: 'You’ve been signed out. Sign in again.',
  unavailable: 'Couldn’t reach your Vela account. Check your connection, then try again.'
} as Record<string, string>)[code] ?? 'Something went wrong with your Vela account. Try again.'

function AccountPane() {
  const [username, setUsername] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [creating, setCreating] = useState(false)
  const [recovery, setRecovery] = useState(false)
  const [recoveryInput, setRecoveryInput] = useState('')
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newPin, setNewPin] = useState('')
  const [confirmNewPin, setConfirmNewPin] = useState('')
  const [devices, setDevices] = useState<{ device_id: string; device_name: string; created_at: number; current: boolean }[]>([])
  const [editing, setEditing] = useState<'name' | 'pin' | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorReport | null>(null)
  useEffect(() => { accountApi.call('status').finally(() => accountApi.status().then(s => setUsername(s.username))) }, [])
  useEffect(() => { if (username) accountApi.call('devices').then(r => { if (r.status === 200) setDevices(r.data.devices ?? []) }) }, [username])
  const fail = (action: string, code: string, details?: unknown) =>
    setError({ title: 'Vela account', message: accountMessage(code), where: 'Settings › Account', doing: action, details: details ?? `Error code: ${code}` })
  const run = async (action: string, body?: Record<string, unknown>) => {
    setBusy(true); setError(null)
    try {
      const result = await accountApi.call(action, body)
      if (result.status < 200 || result.status >= 300) { const code = result.data.error?.code ?? 'unavailable'; fail(action, code, `HTTP ${result.status}, error code: ${code}`); return null }
      setUsername((await accountApi.status()).username)
      return result.data
    } catch (err) { fail(action, 'unavailable', errorText(err)); return null }
    finally { setBusy(false) }
  }
  const pinField = (value: string, set: (v: string) => void, extra?: Partial<React.InputHTMLAttributes<HTMLInputElement>>) =>
    <input className="text-input" type="password" inputMode="numeric" maxLength={6} value={value} onChange={e => set(e.target.value.replace(/\D/g, ''))} {...extra} />
  const signIn = async () => {
    if (creating && pin !== confirmPin) { setError({ title: 'Vela account', message: 'The PINs don’t match.' }); return }
    const result = await run(creating ? 'register' : 'login', { username: name, pin, deviceName: 'Vela on Windows' })
    if (!result) return
    setRecoveryCode(result.recoveryCode ?? null); setPin(''); setConfirmPin('')
    if (creating) { const { accountKey } = await accountApi.status(); if (accountKey) localStorage.setItem(revisionKey(accountKey), '0') }
    else if (!useLibrary.getState().favorites.length && !useLibrary.getState().recents.length && !useLibrary.getState().watchProgress.length) {
      const saved = await accountApi.call('download')
      if (saved.status === 200 && saved.data.payload) {
        applyBackup(JSON.stringify(saved.data.payload))
        const { accountKey } = await accountApi.status()
        if (accountKey) {
          localStorage.setItem(revisionKey(accountKey), String(saved.data.revision))
          localStorage.setItem(hashKey(accountKey), await backupHash(saved.data.payload))
        }
      }
    }
  }
  const backUp = async () => {
    const current = await accountApi.call('download')
    if (current.status !== 200 && current.status !== 404) { const code = current.data.error?.code ?? 'unavailable'; fail('upload', code, `HTTP ${current.status}, error code: ${code}`); return }
    const revision = current.status === 200 ? current.data.revision : 0
    const result = await run('upload', { baseRevision: revision, payload: JSON.parse(buildBackup()) })
    if (!result) return
    const { accountKey } = await accountApi.status()
    if (accountKey) {
      const payload = JSON.parse(buildBackup()) as Record<string, unknown>
      localStorage.setItem(revisionKey(accountKey), String(result.revision))
      localStorage.setItem(hashKey(accountKey), await backupHash(payload))
    }
    toast('Backed up')
  }
  const restore = async () => {
    if (!(await confirmAction('Replace this computer’s data?', 'Your favourites, watch history and settings here are replaced by your account’s backup.', 'Replace', { danger: true }))) return
    const result = await run('download')
    if (!result?.payload) return
    applyBackup(JSON.stringify(result.payload))
    const { accountKey } = await accountApi.status()
    if (accountKey) { localStorage.setItem(revisionKey(accountKey), String(result.revision)); localStorage.setItem(hashKey(accountKey), await backupHash(result.payload)) }
    toast('Restored from your account')
  }
  const signOutDevice = async (d: { device_id: string; device_name: string; current: boolean }) => {
    if (!(await confirmAction(`Sign out ${d.current ? 'this computer' : d.device_name}?`, d.current ? 'What’s on this computer stays here.' : 'What’s on that device stays there. It can sign in again any time.', 'Sign out'))) return
    if (await run(`revoke:${d.device_id}`)) { const list = await run('devices'); setDevices(list?.devices ?? []) }
  }
  return <div aria-busy={busy}>
    {!username ? <>
      <Group footer="Keeps your favourites, history and settings the same on every device.">
        <div className="form-row"><Segmented label="Account" small value={creating ? 'create' : 'signin'} onChange={v => { setCreating(v === 'create'); setError(null) }}
          options={[{ value: 'signin', label: 'Sign in' }, { value: 'create', label: 'Create account' }]} /></div>
        <Field label="Username"><input className="text-input" value={name} onChange={e => setName(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} /></Field>
        <Field label={recovery ? 'New PIN' : 'PIN'} hint={creating || recovery ? '4 or 6 digits' : undefined}>{pinField(pin, setPin)}</Field>
        {creating && <Field label="Confirm PIN">{pinField(confirmPin, setConfirmPin)}</Field>}
        {recovery && !creating && <Field label="Recovery code"><input className="text-input code" value={recoveryInput} onChange={e => setRecoveryInput(e.target.value)} spellCheck={false} /></Field>}
        <div className="form-row">
          {!creating ? <button className="btn small quiet" onClick={() => setRecovery(r => !r)}>{recovery ? 'Sign in with your PIN' : 'Forgot your PIN?'}</button> : <span />}
          {recovery && !creating
            ? <button className="btn btn-primary small" disabled={busy || !name || !pin || !recoveryInput} onClick={async () => {
                const result = await run('recover', { username: name, pin, recoveryCode: recoveryInput, deviceName: 'Vela on Windows' })
                if (result) { setRecoveryCode(result.recoveryCode ?? null); setPin(''); setRecoveryInput(''); setRecovery(false) }
              }}>Reset PIN and sign in</button>
            : <button className="btn btn-primary small" disabled={busy || !name || !pin || (creating && !confirmPin)} onClick={signIn}>{creating ? 'Create account' : 'Sign in'}</button>}
        </div>
      </Group>
    </> : <>
      <AccountSummary username={username} />
      <Group title="Backup">
        <Field label="Back up this computer"><button className="btn small" disabled={busy} onClick={backUp}>Back up now</button></Field>
        <Field label="Restore from your account" hint="Replaces what’s on this computer"><button className="btn small" disabled={busy} onClick={restore}>Restore…</button></Field>
      </Group>
      <Group title="Profile">
        <Field label="Username" hint={editing === 'name' ? undefined : username}>
          {editing !== 'name' && <button className="btn small" onClick={() => setEditing('name')}>Change…</button>}
        </Field>
        {editing === 'name' && <>
          <Field label="New username"><input className="text-input" autoFocus value={newName} onChange={e => setNewName(e.target.value)} spellCheck={false} /></Field>
          <Field label=""><button className="btn small" onClick={() => { setEditing(null); setNewName('') }}>Cancel</button><button className="btn btn-primary small" disabled={busy || !newName} onClick={async () => { if (await run('rename', { next: newName })) { setNewName(''); setEditing(null); toast('Username changed') } }}>Save</button></Field>
        </>}
        <Field label="PIN">
          {editing !== 'pin' && <button className="btn small" onClick={() => setEditing('pin')}>Change…</button>}
        </Field>
        {editing === 'pin' && <>
          <Field label="Current PIN">{pinField(pin, setPin, { autoFocus: true })}</Field>
          <Field label="New PIN" hint="4 or 6 digits">{pinField(newPin, setNewPin)}</Field>
          <Field label="Confirm new PIN">{pinField(confirmNewPin, setConfirmNewPin)}</Field>
          <Field label=""><button className="btn small" onClick={() => { setEditing(null); setPin(''); setNewPin(''); setConfirmNewPin('') }}>Cancel</button><button className="btn btn-primary small" disabled={busy || !pin || !newPin || !confirmNewPin} onClick={async () => { if (newPin !== confirmNewPin) { setError({ title: 'Vela account', message: 'The new PINs don’t match.' }); return } if (await run('changePin', { currentPin: pin, newPin })) { setPin(''); setNewPin(''); setConfirmNewPin(''); setEditing(null); toast('PIN changed') } }}>Save</button></Field>
        </>}
      </Group>
      <Group title="Signed-in devices">
        {devices.map(d => (
          <Field key={d.device_id} label={<>{d.current ? 'This computer' : d.device_name}</>} hint={`Signed in ${agoPhrase(d.created_at)}`}>
            <button className="btn small" onClick={() => signOutDevice(d)}>Sign out</button>
          </Field>
        ))}
        <Field label="">
          <button className="btn small quiet" disabled={busy} onClick={async () => {
            const finish = showStatus('Refreshing…')
            const list = await run('devices')
            if (list) { setDevices(list.devices ?? []); finish({ ok: true, text: 'Up to date' }) }
            else finish({ ok: false, text: 'Couldn’t refresh' })
          }}><Icon name="refresh" size={12} />Refresh</button>
        </Field>
      </Group>
      <Group>
        <Field label="Delete account" hint="Deletes the account’s backup and signs out every device">
          {deleting
            ? <>{pinField(pin, setPin, { placeholder: 'Your PIN', autoFocus: true })}<button className="btn small" onClick={() => { setDeleting(false); setPin('') }}>Cancel</button><button className="btn small danger-fill" disabled={!pin || busy} onClick={() => run('deleteAccount', { pin })}>Delete account</button></>
            : <button className="btn small danger" onClick={() => setDeleting(true)}>Delete…</button>}
        </Field>
      </Group>
    </>}
    {recoveryCode && (
      <Group title="Save your recovery code" footer="You need it to reset your PIN. It’s shown only this once.">
        <Field label={<span className="text-input code" style={{ display: 'inline-flex', alignItems: 'center', userSelect: 'text' }}>{recoveryCode}</span>}>
          <button className="btn small" onClick={() => { void navigator.clipboard.writeText(recoveryCode); toast('Recovery code copied') }}><Icon name="copy" size={12} />Copy</button>
          <button className="btn btn-primary small" onClick={() => setRecoveryCode(null)}>Done</button>
        </Field>
      </Group>
    )}
    <FormError report={error} />
  </div>
}

// ── General ───────────────────────────────────────────────────────────

function General() {
  const s = useSettings()
  const [key, setKey] = useState(s.credential)
  const [update, setUpdate] = useState<UpdateCheckResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [installError, setInstallError] = useState<string | null>(null)
  useEffect(() => setKey(s.credential), [s.credential])
  useEffect(() => window.vela.on('update-download-progress', setProgress), [])

  const check = async () => { setChecking(true); setInstallError(null); setUpdate(await window.vela.updater.check()); setChecking(false) }
  const install = async () => {
    if (!update) return
    setProgress(0); setInstallError(null)
    const r = await window.vela.updater.apply(update.downloadUrl, update.releaseUrl)
    if (!r.ok) { setProgress(null); setInstallError(r.error ?? 'No details') }
  }
  return (
    <>
      <Group title="Updates">
        <Field label={`Vela ${window.vela.version}`} hint={update?.error ? undefined : update ? (update.updateAvailable ? `Version ${update.latestVersion} is available` : 'This is the latest version') : undefined}>
          {update?.updateAvailable
            ? <button className="btn btn-primary small" disabled={progress !== null} onClick={install}>{progress !== null ? `Downloading · ${Math.round(progress * 100)}%` : 'Install update'}</button>
            : <button className="btn small" disabled={checking} onClick={check}>{checking ? 'Checking…' : 'Check for updates'}</button>}
        </Field>
      </Group>
      <FormError report={update?.error ? { title: 'Couldn’t check for updates', message: 'Couldn’t check for updates. Check your connection, then try again.', where: 'Settings › General', doing: 'Checking for updates', details: update.error } : null} />
      <FormError report={installError ? { title: 'Couldn’t install the update', message: 'Couldn’t install the update. The release page has the installer.', where: 'Settings › General', doing: `Installing Vela ${update?.latestVersion ?? ''}`, details: installError } : null} />
      <Group title="Catalogue" footer="Optional. Use your own key if titles stop loading.">
        <Field label="TMDB API key">
          <input className="text-input" type="password" value={key} placeholder="Using Vela’s key" onChange={e => setKey(e.target.value)}
            onBlur={() => key !== s.credential && (s.set({ credential: key.trim() }), toast(key.trim() ? 'Key saved' : 'Using Vela’s key'))} spellCheck={false} />
        </Field>
      </Group>
      <SubDL />
    </>
  )
}

/** SubDL API key: more caption languages for every server and anime. Stored encrypted by main. */
function SubDL() {
  const [status, setStatus] = useState<{ connected: boolean; error?: string } | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ErrorReport | null>(null)
  useEffect(() => { window.vela.subdl.status().then(setStatus).catch(() => setStatus({ connected: false })) }, [])
  const connect = async () => {
    setBusy(true); setError(null)
    try {
      setStatus(await window.vela.subdl.setKey(key))
      setKey('')
      toast('SubDL connected')
    } catch (err) {
      setError({ title: 'Couldn’t connect SubDL', message: 'That key didn’t work. Check it, then try again.', where: 'Settings › General', doing: 'Connecting SubDL', details: err })
    } finally { setBusy(false) }
  }
  const disconnect = async () => {
    if (!(await confirmAction('Disconnect SubDL?', 'Its captions stop appearing in the player. You’ll need the key to connect again.', 'Disconnect'))) return
    await window.vela.subdl.clear(); setStatus({ connected: false }); toast('SubDL disconnected')
  }
  return (
    <>
      <Group title="More captions" footer="Adds caption languages that some titles don’t come with.">
        {status === null ? (
          <Field label="SubDL" hint="Checking…" />
        ) : status.connected ? (
          <Field label="SubDL" hint={status.error ? 'Connected, but the last lookup failed' : 'Connected'}>
            <button className="btn small" onClick={disconnect}>Disconnect</button>
          </Field>
        ) : (
          <Field label="SubDL API key" hint="Free at subdl.com" stack>
            <input className="text-input grow" type="password" value={key} placeholder="Paste your key" spellCheck={false} autoComplete="off"
              onChange={e => setKey(e.target.value)} onKeyDown={e => e.key === 'Enter' && key.trim() && !busy && connect()} />
            <button className="btn small quiet" onClick={() => window.vela.openExternal('https://subdl.com/panel')}>Get a key<Icon name="external" size={12} /></button>
            <button className="btn btn-primary small" disabled={busy || !key.trim()} onClick={connect}>{busy ? 'Checking…' : 'Connect'}</button>
          </Field>
        )}
      </Group>
      <FormError report={error ?? (status?.connected && status.error ? { title: 'SubDL', message: 'The last caption lookup failed.', where: 'Settings › General', doing: 'Looking up captions', details: status.error } : null)} />
    </>
  )
}

// ── Playback ──────────────────────────────────────────────────────────

function Playback() {
  const s = useSettings()
  const [saved, setSaved] = useState(false)
  if (saved) return <SavedVideos onBack={() => setSaved(false)} />
  const overrides = Object.entries(s.introOverrides ?? {})
  return (
    <>
      <h2 className="prefs-pane-title">Playback</h2>
      <Group title="Skipping">
        <Field label="Skip back and forward by" hint="Also used by the arrow keys and double-click">
          <Segmented label="Skip interval" small value={String(s.seekInterval)} onChange={v => s.set({ seekInterval: Number(v) })}
            options={SEEK_OPTIONS.map(v => ({ value: String(v), label: `${v}s` }))} />
        </Field>
        <Field label="Skip intros automatically" hint="In a watch party, only the host skips">
          <Toggle label="Skip intros automatically" checked={!!s.autoSkipIntro} onChange={v => s.set({ autoSkipIntro: v })} />
        </Field>
      </Group>
      <Group title="Quick Resume" footer="Keeps what’s already loaded when you stop watching, so the title starts at once next time.">
        <QuickResumeRows toggle={(checked, onChange) => <Toggle label="Quick Resume" checked={checked} onChange={onChange} />} onOpen={() => setSaved(true)} />
      </Group>
      <Group title="Captions">
        <Field label="Caption size">
          <select aria-label="Caption size" value={String(s.captionScale ?? 1)} onChange={e => s.set({ captionScale: Number(e.target.value) })}>
            {CAPTION_SIZES.map(c => <option key={c.v} value={String(c.v)}>{c.label.charAt(0) + c.label.slice(1).toLowerCase()}</option>)}
          </select>
        </Field>
        {(window.vela.platform === 'win32' || window.vela.platform === 'android') && (
          <Field label="Caption style" hint="Colour, font and background">
            <button className="btn small" onClick={() => window.vela.captions.openSettings()}>{window.vela.platform === 'android' ? 'Open Android settings' : 'Open Windows settings'}<Icon name="external" size={12} /></button>
          </Field>
        )}
      </Group>
      <Group title="Rotation">
        <Field label="Rotate">
          <Segmented label="Rotate direction" small value={s.rotateClockwise === false ? 'anti' : 'clock'} onChange={v => s.set({ rotateClockwise: v === 'clock' })}
            options={[{ value: 'clock', label: 'Clockwise' }, { value: 'anti', label: 'Anticlockwise' }]} />
        </Field>
      </Group>
      {overrides.length > 0 && (
        <Group title="Intro times from an earlier version" footer="These still skip the intro in every episode of these shows.">
          {overrides.map(([key, o]) => (
            <Field key={key} label={o.title || 'Untitled show'} hint={o.start == null || o.end == null ? 'Incomplete, so not used' : `${formatTime(o.start)} to ${formatTime(o.end)}`}>
              <button className="tb-btn danger" aria-label={`Remove the intro time for ${o.title || 'this show'}`} title="Remove" onClick={() => {
                const next = { ...s.introOverrides }; delete next[key]; s.set({ introOverrides: next })
              }}><Icon name="trash" size={15} /></button>
            </Field>
          ))}
        </Group>
      )}
    </>
  )
}

// ── Appearance ────────────────────────────────────────────────────────

function Appearance() {
  const s = useSettings()
  return (
    <>
      <Group title="Posters">
        <Field label="Poster size">
          <Segmented label="Poster size" small value={s.cardSize} onChange={v => s.set({ cardSize: v })} options={[{ value: 'compact', label: 'Compact' }, { value: 'large', label: 'Large' }]} />
        </Field>
      </Group>
      <Group title="Performance" footer="For slower computers.">
        <Field label="Performance mode" hint="Turns off see-through effects">
          <Toggle label="Performance mode" checked={s.performanceMode} onChange={v => s.set({ performanceMode: v, ultraPerformanceMode: v ? s.ultraPerformanceMode : false })} />
        </Field>
        <Field label="Maximum performance" hint="Also turns off shadows and page animations">
          <Toggle label="Maximum performance" checked={s.ultraPerformanceMode} onChange={v => s.set({ ultraPerformanceMode: v, performanceMode: v || s.performanceMode })} />
        </Field>
        <Field label="Reduce animations" hint="Turns off all movement, including the player’s">
          <Toggle label="Reduce animations" checked={s.reduceAnimations} onChange={v => s.set({ reduceAnimations: v })} />
        </Field>
      </Group>
    </>
  )
}

// ── Servers ───────────────────────────────────────────────────────────

function Servers({ kind }: { kind: 'regular' | 'anime' }) {
  const list = useSettings(s => (kind === 'anime' ? s.animeServers : s.servers))
  const set = useSettings(s => s.set)
  const disabled = useSettings(s => kind === 'anime' && !s.animeEnabled)
  const [editing, setEditing] = useState<{ index: number | null; name: string; base: string } | null>(null)
  const [editError, setEditError] = useState<string | null>(null)
  const [status, setStatus] = useState<Record<string, boolean | 'testing'>>({})
  const save = (next: StreamServer[]) => set(kind === 'anime' ? { animeServers: next } : { servers: next })
  const via = useDebridLink(s => s.via)
  const linkAddress = useDebridLink(s => s.address)
  // Positions in the stored list that are shown. A hidden server keeps its place when the others move.
  const shown = kind === 'anime' ? list.map((_, i) => i) : shownServerIndices(list, via)

  const test = async (s: StreamServer) => {
    setStatus(x => ({ ...x, [s.id]: 'testing' }))
    const base = s.base.replace(/\/+$/, '')
    const ok = await window.vela.checkServer(kind === 'anime' ? s.base : isTorrentio(s) ? base + '/manifest.json' : base + '/movie/550')
    setStatus(x => ({ ...x, [s.id]: ok }))
  }
  const move = (i: number, d: number) => {
    const j = shown[shown.indexOf(i) + d]
    if (j === undefined) return
    const n = [...list];
    [n[i], n[j]] = [n[j], n[i]]
    save(n)
  }
  const commit = () => {
    if (!editing) return
    const name = editing.name.trim(), base = editing.base.trim()
    if (!name) { setEditError('Give the server a name.'); return }
    if (!/^https:\/\/[^\s]+\.[^\s]+$/i.test(base)) { setEditError('Enter an address that starts with https://'); return }
    const n = [...list]
    if (editing.index === null) n.push({ id: uuid(), name, base }); else n[editing.index] = { ...n[editing.index], name, base }
    save(n); setEditing(null); setEditError(null)
  }
  const remove = async (i: number) => {
    if (!(await confirmAction(`Delete ${list[i].name}?`, 'You can add it again later with its address.', 'Delete', { danger: true }))) return
    save(list.filter((_, j) => j !== i))
  }
  const restore = async () => {
    if (!(await confirmAction('Restore the default servers?', 'Servers you added are removed and the order goes back to the start.', 'Restore defaults'))) return
    save(kind === 'anime' ? DEFAULT_ANIME_SERVERS : DEFAULT_SERVERS); toast('Default servers restored')
  }
  const statusText = (id: string) => status[id] === 'testing' ? 'Testing…' : status[id] === true ? 'Working' : status[id] === false ? 'Not responding' : null

  return (
    <Group
      title={kind === 'anime' ? 'Anime servers' : 'Servers'}
      footer={kind === 'anime' ? 'The first server fills the Anime section.' : 'Titles play from the top server first. You can switch servers in the player.'}
    >
      <div className={cx('server-list', disabled && 'is-disabled')}>
        {shown.map((i, at) => {
          const s = list[i]
          const name = kind === 'anime' ? s.name : serverLabel(s, via)
          const linked = kind !== 'anime' && isTorrentio(s)
          const state = statusText(s.id)
          return (
            <div key={s.id} className="server-row">
              <span className={cx('server-dot', status[s.id] === true && 'ok', status[s.id] === false && 'bad', status[s.id] === 'testing' && 'testing')} aria-hidden="true" />
              <div className="server-text">
                <div className="server-name">{name}</div>
                <div className="form-hint clamp-1">{state ?? (kind === 'anime' ? s.base : serverAddress(s, via, linkAddress)).replace(/^https?:\/\//, '')}</div>
              </div>
              <button className="tb-btn" aria-label={`Move ${name} up`} title="Move up" disabled={at === 0} onClick={() => move(i, -1)}><Icon name="chevronLeft" className="rot90" /></button>
              <button className="tb-btn" aria-label={`Move ${name} down`} title="Move down" disabled={at === shown.length - 1} onClick={() => move(i, 1)}><Icon name="chevronRight" className="rot90" /></button>
              <button className="btn small" disabled={status[s.id] === 'testing'} onClick={() => test(s)}>Test</button>
              {/* Real-Debrid / Vela Tunnel comes and goes with the account below: it isn't edited or deleted here. */}
              {!linked && <button className="btn small" onClick={() => { setEditError(null); setEditing({ index: i, name: s.name, base: s.base }) }}>Edit</button>}
              {!linked && <button className="tb-btn danger" aria-label={`Delete ${name}`} title="Delete" onClick={() => remove(i)}><Icon name="trash" size={15} /></button>}
            </div>
          )
        })}
        {editing && (
          <div className="server-row editing">
            <input className="text-input" placeholder="Name" aria-label="Server name" value={editing.name} autoFocus onChange={e => setEditing({ ...editing, name: e.target.value })} />
            <input className="text-input grow" placeholder="https://" aria-label="Server address" value={editing.base} onChange={e => setEditing({ ...editing, base: e.target.value })} onKeyDown={e => e.key === 'Enter' && commit()} spellCheck={false} />
            <button className="btn small" onClick={() => { setEditing(null); setEditError(null) }}>Cancel</button>
            <button className="btn btn-primary small" onClick={commit}>Save</button>
            {editError && <div className="form-error" style={{ width: '100%' }}>{editError}</div>}
          </div>
        )}
        <div className="server-actions">
          <button className="btn small" onClick={() => { setEditError(null); setEditing({ index: null, name: '', base: 'https://' }) }}><Icon name="plus" size={12} />Add server</button>
          <button className="btn small quiet" onClick={restore}>Restore defaults</button>
        </div>
      </div>
    </Group>
  )
}

/**
 * How the Real-Debrid / Vela Tunnel server reaches Real-Debrid: through a Vela Tunnel (a laptop at home that the
 * traffic goes through), or with your own API token. One at a time: connecting one replaces the other. Main stores
 * either one encrypted.
 */
function DebridAccounts() {
  const [status, setStatus] = useState<DebridStatus | null>(null)
  const [token, setToken] = useState('')
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState<'key' | 'tunnel' | null>(null)
  const [error, setError] = useState<ErrorReport | null>(null)
  useEffect(() => { window.vela.debrid.status().then(setStatus).catch(() => setStatus({ connected: false })) }, [])

  const changed = (next: DebridStatus) => { setStatus(next); announceDebridChange() }
  const connectKey = async () => {
    setBusy('key'); setError(null)
    try {
      changed(await window.vela.debrid.setToken(token))
      setToken('')
      toast('Real-Debrid connected')
    } catch (err) {
      setError({ title: 'Couldn’t connect Real-Debrid', message: 'That token didn’t work. Copy it again from real-debrid.com, then try again.', where: 'Settings › Servers', doing: 'Connecting Real-Debrid', details: err })
    } finally { setBusy(null) }
  }
  const connectTunnel = async () => {
    setBusy('tunnel'); setError(null)
    try {
      const next = await window.vela.debrid.setTunnel(address, password)
      changed(next)
      setPassword('')
      toast('Vela Tunnel connected')
    } catch (err) {
      setError({ title: 'Couldn’t connect to the Vela Tunnel', message: 'Check the address and password, and that the tunnel’s computer is on.', where: 'Settings › Servers', doing: 'Connecting a Vela Tunnel', details: err })
    } finally { setBusy(null) }
  }
  const disconnect = async (what: string) => {
    if (!(await confirmAction(`Disconnect ${what}?`, 'Its server disappears from the list until you connect again.', 'Disconnect'))) return
    await window.vela.debrid.clear()
    changed({ connected: false })
    toast(`${what} disconnected`)
  }

  const viaTunnel = !!status?.connected && status.via === 'tunnel'
  const viaKey = !!status?.connected && status.via !== 'tunnel'
  const t = status?.tunnel
  // Through a tunnel the account is the tunnel owner's: only the password's own details are shown.
  const tunnelHint = viaTunnel
    ? [typeof t?.capMbps === 'number' ? capMessage(t.capMbps) : null, t?.allowDownloads === false ? 'This password can’t download.' : t && t.offlineDownloads === false && t.nickname !== undefined ? 'This tunnel needs an update before it can download.' : null].filter(Boolean).join(' ') || 'Connected'
    : undefined
  const premiumHint = status?.premium === false ? 'This account has no premium time left, so nothing can play'
    : status?.expiration ? `Premium until ${new Date(status.expiration).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}` : 'Connected'
  const statusError: ErrorReport | null = status?.connected && status.error
    ? { title: viaTunnel ? 'Vela Tunnel' : 'Real-Debrid', message: viaTunnel ? 'The tunnel isn’t answering right now.' : 'Real-Debrid isn’t answering right now.', where: 'Settings › Servers', doing: 'Checking the connection', details: [status.error, typeof t?.capMbps === 'number' ? capDetail(t.capMbps) : null] }
    : null
  return (
    <>
      <Group title="Vela Tunnel" footer="The tunnel’s owner can see what you watch through it, and this computer’s name, IP address and system details.">
        {status === null ? <Field label="Vela Tunnel" hint="Checking…" /> : viaTunnel ? (
          <Field label={t?.nickname ? `Connected as ${t.nickname}` : 'Connected'} hint={tunnelHint}>
            <button className="btn small" onClick={() => disconnect('Vela Tunnel')}>Disconnect</button>
          </Field>
        ) : viaKey ? (
          <Field label="Not in use" hint="Your own Real-Debrid account is connected below. Disconnect it to use a tunnel." />
        ) : (
          <>
            <Field label="Address" hint="For example home.duckdns.org">
              <input className="text-input" value={address} placeholder="home.duckdns.org" spellCheck={false} autoComplete="off" onChange={e => setAddress(e.target.value)} />
            </Field>
            <Field label="Password">
              <input className="text-input" type="password" value={password} spellCheck={false} autoComplete="off"
                onChange={e => setPassword(e.target.value)} onKeyDown={e => e.key === 'Enter' && address.trim() && password.trim() && !busy && connectTunnel()} />
            </Field>
            <Field label="">
              <button className="btn btn-primary small" disabled={!!busy || !address.trim() || !password.trim()} onClick={connectTunnel}>{busy === 'tunnel' ? 'Connecting…' : 'Connect'}</button>
            </Field>
          </>
        )}
      </Group>
      <Group title="Real-Debrid" footer="Use your own Real-Debrid account instead of a tunnel.">
        {status === null ? <Field label="Real-Debrid" hint="Checking…" /> : viaKey ? (
          <Field label={status.username ? `Connected as ${status.username}` : 'Connected'} hint={premiumHint}>
            <button className="btn small" onClick={() => disconnect('Real-Debrid')}>Disconnect</button>
          </Field>
        ) : viaTunnel ? (
          <Field label="Not in use" hint="Your Vela Tunnel is connected." />
        ) : (
          <Field label="API token" hint="Find it at real-debrid.com/apitoken" stack>
            <input className="text-input grow" type="password" value={token} placeholder="Paste your token" spellCheck={false} autoComplete="off"
              onChange={e => setToken(e.target.value)} onKeyDown={e => e.key === 'Enter' && token.trim() && !busy && connectKey()} />
            <button className="btn small quiet" onClick={() => window.vela.openExternal('https://real-debrid.com/apitoken')}>Get token<Icon name="external" size={12} /></button>
            <button className="btn btn-primary small" disabled={!!busy || !token.trim()} onClick={connectKey}>{busy === 'key' ? 'Connecting…' : 'Connect'}</button>
          </Field>
        )}
      </Group>
      <FormError report={error ?? statusError} />
    </>
  )
}

// ── Anime ─────────────────────────────────────────────────────────────

function AnimePane() {
  const enabled = useSettings(s => s.animeEnabled)
  const set = useSettings(s => s.set)
  return (
    <>
      <Group>
        <Field label="Show anime" hint="Adds the Anime section, and keeps anime out of Home"><Toggle label="Show anime" checked={enabled} onChange={v => set({ animeEnabled: v })} /></Field>
      </Group>
      <Servers kind="anime" />
    </>
  )
}

// ── Data ──────────────────────────────────────────────────────────────

function DataPane() {
  const clearSearches = useLibrary(s => s.clearSearches)
  const replaceAll = useLibrary(s => s.replaceAll)
  const clearHistory = async () => {
    if (!(await confirmAction('Clear watch history?', 'Continue watching empties and every saved position is forgotten.', 'Clear history', { danger: true }))) return
    replaceAll({ recents: [], watchProgress: [] }); toast('Watch history cleared')
  }
  return (
    <>
      <Group title="Backup" footer="A backup has your favourites, history, servers and settings. Vela on iPhone can open it too.">
        <Field label="Export backup"><button className="btn small" onClick={exportBackup}>Export…</button></Field>
        <Field label="Import backup" hint="Replaces what’s on this computer"><button className="btn small" onClick={() => importBackup(confirmAction)}>Import…</button></Field>
      </Group>
      <Group title="History">
        <Field label="Recent searches"><button className="btn small" onClick={() => { clearSearches(); clearSearches(true); toast('Recent searches cleared') }}>Clear</button></Field>
        <Field label="Watch history" hint="Continue watching and where you stopped in each title"><button className="btn small danger" onClick={clearHistory}>Clear…</button></Field>
      </Group>
    </>
  )
}

// ── Devices ───────────────────────────────────────────────────────────

function DevicesPane() {
  const status = useLink(s => s.status)
  useEffect(() => startLinkStatus(), [])
  const ago = (t: number | null) => (t ? agoPhrase(t) : 'never')
  const copy = async (dir: 'to' | 'from', d: { deviceId: string; name: string }) => {
    const ok = dir === 'from'
      ? await confirmAction(`Replace this computer’s data with ${d.name}’s?`, 'Favourites, watch history and settings here are replaced by the ones on the iPhone.', 'Replace', { danger: true })
      : await confirmAction(`Replace ${d.name}’s data with this computer’s?`, `${d.name} asks to confirm before anything changes.`, 'Send')
    if (ok) window.vela.link.action(dir === 'to' ? 'fresh-copy-to' : 'fresh-copy-from', d.deviceId)
  }
  const forget = async (d: { deviceId: string; name: string }) => {
    if (!(await confirmAction(`Forget ${d.name}?`, 'To connect again, it has to scan a new code. What was already copied stays here.', 'Forget', { danger: true }))) return
    window.vela.link.forget(d.deviceId)
  }
  const linkError: ErrorReport | null = status && !status.listening && status.error
    ? { title: 'iPhones can’t find this computer', message: 'iPhones can’t find this computer right now. Restart Vela, and allow it through the firewall if Windows asks.', where: 'Settings › Devices', doing: 'Listening for iPhones', details: [status.error, `Addresses: ${status.addresses.join(', ') || 'none'}`, `Port: ${status.port}`] }
    : null
  return (
    <>
      <Group title="This computer" footer="Your iPhone finds this computer when both are on the same Wi‑Fi network.">
        <Field label={status?.deskName ?? 'This computer'} hint={!status ? 'Starting…' : status.listening ? 'Ready for iPhones to connect' : 'Not available'}>
          <button className="btn btn-primary small" onClick={() => { window.vela.showMainWindow(); window.vela.link.startPairing().then(() => window.vela.window.close()) }}>Connect an iPhone…</button>
        </Field>
      </Group>
      <FormError report={linkError} />
      {!!status?.devices.length && status.devices.map(d => (
        <Group key={d.deviceId} title={d.name}>
          <Field label={<span className="device-status"><span className={cx('server-dot', d.connected && 'ok')} aria-hidden="true" />{d.connected ? 'Connected' : `Last seen ${ago(d.lastSeen)}`}</span>}
            hint={d.syncEnabled ? `Synced ${ago(d.lastSync)}` : 'Not syncing'}>
            {d.connected && <button className="btn small" onClick={() => window.vela.link.disconnect(d.deviceId)}>Disconnect</button>}
            <button className="btn small danger" onClick={() => forget(d)}>Forget…</button>
          </Field>
          <Field label="Keep in sync" hint="Favourites, watch history and settings">
            <Toggle label={`Keep in sync with ${d.name}`} checked={d.syncEnabled} onChange={v => window.vela.link.update(d.deviceId, { syncEnabled: v })} />
          </Field>
          <Field label="Reconnect automatically" hint="When off, connect from the iPhone">
            <Toggle label="Reconnect automatically" checked={d.autoReconnect} onChange={v => window.vela.link.update(d.deviceId, { autoReconnect: v })} />
          </Field>
          <Field label="Sync now"><button className="btn small" disabled={!d.connected || !d.syncEnabled} onClick={() => { window.vela.link.action('sync-now', d.deviceId); toast('Syncing…') }}><Icon name="sync" size={12} />Sync now</button></Field>
          <Field label="Start over from one side" hint={d.connected ? 'Copies everything one way, replacing the other side' : 'Connect the iPhone first'} stack>
            <button className="btn small" disabled={!d.connected} onClick={() => copy('to', d)}>Send this computer’s data</button>
            <button className="btn small" disabled={!d.connected} onClick={() => copy('from', d)}>Get {d.name}’s data</button>
          </Field>
        </Group>
      ))}
      {status && !status.devices.length && (
        <Group title="iPhones"><Field label="No iPhones connected yet" hint="Choose Connect an iPhone to start." /></Group>
      )}
    </>
  )
}
