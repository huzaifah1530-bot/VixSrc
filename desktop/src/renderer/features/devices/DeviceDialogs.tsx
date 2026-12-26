import { useEffect, useState } from 'react'
import { Icon } from '@/components/Icon'
import { CopyDetailsButton } from '@/components/Media'
import { useLink } from '@/stores/link'
import { cx } from '@/lib/format'

/** The iPhones paired with this computer, and the pairing code for a new one. */
export function ConnectDialog() {
  const { dialogOpen, status, pairRequestFrom, closeConnect, showQr, pairAnother } = useLink()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!dialogOpen) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') closeConnect() }
    window.addEventListener('keydown', k)
    return () => { clearInterval(t); window.removeEventListener('keydown', k) }
  }, [dialogOpen, closeConnect])
  if (!dialogOpen) return null
  const pairing = status?.pairing
  const left = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0
  const devices = status?.devices ?? []

  if (!showQr) return (
    <div className="sheet-backdrop" onMouseDown={closeConnect}>
      <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="connect-title" onMouseDown={e => e.stopPropagation()}>
        <h2 id="connect-title" className="sheet-title">Your iPhones</h2>
        <p className="sheet-sub">They reconnect by themselves when Vela is open on both and they’re on the same Wi‑Fi.</p>
        <div className="form-box device-list">
          {devices.map(d => (
            <div key={d.deviceId} className="form-row">
              <div className="form-label">
                <div className="device-status"><span className={cx('server-dot', d.connected && 'ok')} aria-hidden="true" />{d.name}</div>
                <div className="form-hint">{d.connected ? 'Connected' : 'Not connected'}{d.syncEnabled ? ' · Keeps in sync' : ''}</div>
              </div>
              {d.connected && <button className="btn small" onClick={() => window.vela.link.disconnect(d.deviceId)}>Disconnect</button>}
            </div>
          ))}
        </div>
        <div className="sheet-actions">
          <button className="btn quiet" onClick={() => { closeConnect(); window.vela.window.openSettings() }}>Device settings</button>
          <span className="grow" />
          <button className="btn" onClick={() => pairAnother()}><Icon name="plus" size={13} />Connect another</button>
          <button className="btn btn-primary" onClick={closeConnect}>Done</button>
        </div>
      </div>
    </div>
  )

  const expired = !pairing || left <= 0
  return (
    <div className="sheet-backdrop" onMouseDown={closeConnect}>
      <div className="sheet is-centered" role="dialog" aria-modal="true" aria-labelledby="connect-title" onMouseDown={e => e.stopPropagation()}>
        <h2 id="connect-title" className="sheet-title">{pairRequestFrom ? `Connect ${pairRequestFrom}` : 'Connect your iPhone'}</h2>
        <p className="sheet-sub">In Vela on your iPhone, go to Settings › Devices and scan this code.</p>
        <div className="qr-frame">
          {!expired ? <img src={pairing.qr} alt="Pairing code" /> : (
            <button className="btn" onClick={() => pairAnother()}><Icon name="refresh" size={13} />New code</button>
          )}
        </div>
        <p className="form-hint center tabular">
          {!expired ? `This code works for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'This code has expired'}
        </p>
        {status?.error && (
          <div className="form-error" style={{ justifyContent: 'center' }}>
            <span>Your iPhone may not find this computer right now.</span>
            <CopyDetailsButton className="small quiet" report={{ title: 'iPhones can’t find this computer', where: 'Connect an iPhone', doing: 'Waiting for an iPhone', details: [status.error, `Computer: ${status.deskName}`, `Addresses: ${status.addresses.join(', ') || 'none'}`, `Port: ${status.port}`] }} />
          </div>
        )}
        <div className="sheet-actions">
          {devices.length > 0 && (
            <button className="btn quiet" onClick={() => { window.vela.link.cancelPairing(); useLink.setState({ showQr: false, pairRequestFrom: null }) }}>
              <Icon name="chevronLeft" size={13} />Your iPhones
            </button>
          )}
          <span className="grow" />
          <button className="btn btn-primary" onClick={closeConnect}>Done</button>
        </div>
      </div>
    </div>
  )
}

/** Confirmation before an iPhone's data replaces this computer's. */
export function OfferDialog() {
  const offer = useLink(s => s.offer)
  const resolve = useLink(s => s.resolveOffer)
  if (!offer) return null
  return (
    <div className="sheet-backdrop" onKeyDown={e => { if (e.key === 'Escape') resolve(false) }}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-labelledby="offer-title">
        <h2 id="offer-title" className="sheet-title">Replace this computer’s data with {offer.name}’s?</h2>
        <p className="sheet-sub">Favourites, watch history, servers and settings here are replaced by the ones on the iPhone. How Vela looks on this computer stays the same.</p>
        {!offer.doc && <p className="form-error">What arrived from the iPhone couldn’t be read, so nothing can be copied. Try again from the iPhone.</p>}
        <div className="sheet-actions">
          <button className="btn" autoFocus onClick={() => resolve(false)}>Cancel</button>
          <button className="btn danger-fill" disabled={!offer.doc} onClick={() => resolve(true)}>Replace</button>
        </div>
      </div>
    </div>
  )
}
