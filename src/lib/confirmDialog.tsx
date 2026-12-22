import { createRoot } from 'react-dom/client'
import { useEffect, useRef } from 'react'

interface ConfirmOptions {
  confirmLabel?: string
  cancelLabel?: string
  // Röd bekräftaknapp för oåterkalleliga åtgärder (radera, ta bort).
  danger?: boolean
}

interface ChoiceOptions extends ConfirmOptions {
  // Ett andra sätt att bekräfta, vid sidan av huvudvalet.
  secondaryLabel?: string
}

type Choice = 'confirm' | 'secondary' | null

function ConfirmDialog({
  message,
  options,
  onResult,
}: {
  message: string
  options: ChoiceOptions
  onResult: (choice: Choice) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      aria-describedby="confirm-message"
      onCancel={(e) => {
        e.preventDefault()
        onResult(null)
      }}
      onClick={(e) => {
        if (e.target === ref.current) onResult(null)
      }}
    >
      <p id="confirm-message" className="confirm-message">
        {message}
      </p>
      <div className="confirm-actions">
        <button type="button" className="btn-secondary" onClick={() => onResult(null)} autoFocus>
          {options.cancelLabel ?? 'Avbryt'}
        </button>
        {options.secondaryLabel && (
          <button type="button" className="btn-secondary" onClick={() => onResult('secondary')}>
            {options.secondaryLabel}
          </button>
        )}
        <button
          type="button"
          className={options.danger ? 'btn-primary btn-danger' : 'btn-primary'}
          onClick={() => onResult('confirm')}
        >
          {options.confirmLabel ?? 'Bekräfta'}
        </button>
      </div>
    </dialog>
  )
}

// Ersätter window.confirm() - samma anrop (await), men en formgiven dialog
// med fokusfälla (native <dialog>.showModal()), Esc = avbryt och
// avbryt som förvald knapp så att Enter aldrig råkar radera något.
export function confirmDialog(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  return choiceDialog(message, options).then((choice) => choice === 'confirm')
}

// Samma dialog med två sätt att bekräfta. null = avbryt.
export function choiceDialog(message: string, options: ChoiceOptions): Promise<Choice> {
  return new Promise((resolve) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const done = (choice: Choice) => {
      root.unmount()
      host.remove()
      resolve(choice)
    }
    root.render(<ConfirmDialog message={message} options={options} onResult={done} />)
  })
}
