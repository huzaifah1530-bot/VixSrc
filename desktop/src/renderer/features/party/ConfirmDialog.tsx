// Confirmation before an action with a consequence the viewer might not
// expect: deleting something, replacing data, leaving a watch party. The
// confirm button always names the action ("Delete download"), never "OK".
// Rendered into the full-screen element when the player is full screen, so
// it is never hidden.
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { isPartyViewer } from '@/lib/party'
import { cx } from '@/lib/format'
import { useModalHost } from './PartyPanel'

interface ConfirmRequest {
  title: string
  message: string
  confirmLabel: string
  /** The action loses something: the button is red. */
  danger: boolean
  /** The other button, when "Cancel" would be ambiguous (cancelling a download). */
  cancelLabel: string
  resolve: (ok: boolean) => void
}
const useConfirm = create<{ request: ConfirmRequest | null }>(() => ({ request: null }))

export function confirmAction(title: string, message: string, confirmLabel: string, options: { danger?: boolean; cancelLabel?: string } = {}): Promise<boolean> {
  // A second request replaces the first; the first counts as cancelled.
  useConfirm.getState().request?.resolve(false)
  return new Promise(resolve => useConfirm.setState({ request: { title, message, confirmLabel, danger: !!options.danger, cancelLabel: options.cancelLabel ?? 'Cancel', resolve } }))
}

/**
 * Runs `run` straight away unless it would pull this viewer out of a watch
 * party, in which case it asks first. `action` names what the viewer chose,
 * e.g. "Playing the next episode".
 */
export async function guardPartyLeave(action: string, run: () => void) {
  if (!isPartyViewer()) { run(); return }
  const ok = await confirmAction('Leave the watch party?', `${action} takes you out of the watch party.`, 'Leave party')
  if (ok) run()
}

export function ConfirmDialog() {
  const request = useConfirm(s => s.request)
  const host = useModalHost()
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  // Destructive actions start on Cancel, so Enter can't delete by accident.
  useEffect(() => { if (request) (request.danger ? cancelRef : confirmRef).current?.focus() }, [request])
  if (!request) return null
  const answer = (ok: boolean) => {
    useConfirm.setState({ request: null })
    request.resolve(ok)
  }
  return createPortal(
    <div className="sheet-backdrop" onMouseDown={() => answer(false)}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); answer(false) } }}>
      <div className="sheet" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-desc"
        onMouseDown={e => e.stopPropagation()}>
        <h2 id="confirm-title" className="sheet-title">{request.title}</h2>
        <p id="confirm-desc" className="sheet-sub">{request.message}</p>
        <div className="sheet-actions">
          <button ref={cancelRef} className="btn" onClick={() => answer(false)}>{request.cancelLabel}</button>
          <button ref={confirmRef} className={cx('btn', request.danger ? 'danger-fill' : 'btn-primary')} onClick={() => answer(true)}>{request.confirmLabel}</button>
        </div>
      </div>
    </div>,
    host
  )
}
