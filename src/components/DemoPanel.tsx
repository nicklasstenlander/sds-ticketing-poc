import { useEffect, useState } from 'react'
import { callFunction, downloadAdminFile } from '../lib/functionsApi'
import { confirmDialog } from '../lib/confirmDialog'
import { formatStockholmDateTime } from '../lib/stockholmTime'

interface DemoEvent {
  id: string
  title: string
  starts_at: string | null
  tickets: { total: number; checked_in: number }
}

// Demon till Apples granskare (Rideau 2.0, fas 4). Visas bara för
// plattformsadmin med en demoarrangör vald, och servern kontrollerar båda.
export function DemoPanel({ onCreateCode }: { onCreateCode: () => Promise<void> }) {
  const [events, setEvents] = useState<DemoEvent[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  async function load() {
    setEvents((await callFunction<{ events: DemoEvent[] }>('admin-demo-tickets', { auth: true })).events)
  }

  async function run(action: () => Promise<string | null>) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      setMessage(await action())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Något gick fel. Försök igen.')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    run(async () => {
      await load()
      return null
    })
  }, [])

  async function createCode() {
    const question = 'Skapa en demokod? Den kan lösas in i 60 dagar av upp till 50 telefoner och visas bara en gång.'
    if (!(await confirmDialog(question, { confirmLabel: 'Skapa demokod' }))) return
    await run(async () => {
      await onCreateCode()
      return null
    })
  }

  async function prepare(event: DemoEvent) {
    const exists = event.tickets.total > 0
    if (exists) {
      const question = `Återställa demobiljetterna till ${event.title}? Koderna är desamma, så PDF:en fortsätter att gälla.`
      if (!(await confirmDialog(question, { confirmLabel: 'Återställ' }))) return
    }
    await run(async () => {
      await callFunction('admin-demo-tickets', { auth: true, body: { event_id: event.id } })
      await load()
      return exists ? 'Demobiljetterna är återställda.' : 'Demobiljetterna är skapade.'
    })
  }

  return (
    <section aria-labelledby="demo-title">
      <h2 id="demo-title" className="text-lg font-extrabold mb-1">
        Demo för Apples granskare
      </h2>
      <p className="text-sm text-[var(--text-muted)] mb-3">
        Fem biljetter utan betalning eller mejl: en grupp på tre, en enkel och en som redan är incheckad. De räknas aldrig som
        försäljning.
      </p>
      <div className="flex flex-col gap-3">
        <div className="card flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-bold">Demokod</p>
            <p className="text-sm text-[var(--text-muted)]">Kan lösas in i 60 dagar av upp till 50 telefoner.</p>
          </div>
          <button type="button" className="btn-secondary" disabled={busy} onClick={createCode}>
            Skapa demokod
          </button>
        </div>
        {events?.length === 0 && <p className="text-[var(--text-muted)]">Det finns inget publicerat demoevent ännu.</p>}
        {events?.map((event) => (
          <div key={event.id} className="card flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-bold break-words">{event.title}</p>
              <p className="text-sm text-[var(--text-muted)]">
                {event.starts_at && `${formatStockholmDateTime(event.starts_at)} · `}
                {event.tickets.total > 0
                  ? `${event.tickets.checked_in} av ${event.tickets.total} demobiljetter incheckade`
                  : 'Inga demobiljetter ännu'}
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => prepare(event)}>
                {event.tickets.total > 0 ? 'Återställ' : 'Skapa demobiljetter'}
              </button>
              {event.tickets.total > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await downloadAdminFile(`admin-demo-tickets?format=pdf&event_id=${event.id}`, 'rideau-demo-tickets.pdf')
                      return null
                    })
                  }
                >
                  Ladda ner PDF
                </button>
              )}
            </div>
          </div>
        ))}
        <p role="status" className="text-sm">
          {message}
        </p>
        {error && (
          <p role="alert" className="text-[var(--danger)] text-sm">
            {error}
          </p>
        )}
      </div>
    </section>
  )
}
