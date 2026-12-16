import { useEffect, useMemo, useState } from 'react'
import { SidePanel } from '../../components/SidePanel'
import { callFunction } from '../../lib/functionsApi'
import { formatStockholmDateTimeLocale } from '../../lib/stockholmTime'
import type { AdminEventRow, AdminOrderRow, EventRow, TicketRow, TicketTypeRow } from '../../lib/types'

interface SplitResponse {
  result: 'split'
  new_order_id: string
  moved: boolean
  ticket_count: number
  emails: { original: boolean | null; new: boolean | null }
}

// "Dela order" (2026-12): valda biljetter bryts ut till en ny order, som
// kan flyttas till en annan speltid och/eller få en egen mottagare. Pris och
// kvitto följer med biljetterna, och minst en biljett blir kvar på ordern.
// Reglerna kontrolleras i databasfunktionen split_paid_order och i
// admin-split-order - panelen visar bara vad som kan väljas.
export function SplitOrderPanel({
  order,
  event,
  tickets,
  ticketTypes,
  onClose,
  onSplit,
}: {
  order: AdminOrderRow | null
  event: EventRow
  tickets: TicketRow[]
  ticketTypes: TicketTypeRow[]
  onClose: () => void
  onSplit: (message: string) => Promise<void> | void
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [targets, setTargets] = useState<AdminEventRow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [targetId, setTargetId] = useState<string>('')
  const [otherRecipient, setOtherRecipient] = useState(false)
  const [newName, setNewName] = useState('')
  const [newEmail, setNewEmail] = useState('')
  const [sendEmail, setSendEmail] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const orderTickets = useMemo(
    () => (order ? tickets.filter((t) => t.order_id === order.id && t.status !== 'void') : []),
    [order, tickets],
  )

  useEffect(() => {
    if (!order) return
    setSelected(new Set())
    setTargetId('')
    setOtherRecipient(false)
    setNewName('')
    setNewEmail('')
    setSendEmail(true)
    setError(null)
    setLoadError(null)
    setTargets(null)
    callFunction<{ events: AdminEventRow[] }>('admin-events', { auth: true })
      .then((res) =>
        setTargets(
          res.events.filter(
            (e) =>
              e.id !== event.id &&
              e.status === 'published' &&
              !e.archived_at &&
              e.title === event.title &&
              (e.venue ?? '') === (event.venue ?? ''),
          ),
        ),
      )
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'Kunde inte hämta speltiderna.'))
  }, [order, event.id, event.title, event.venue])

  const count = selected.size
  const leavesTicket = count < orderTickets.length
  const recipientOk = !otherRecipient || (newName.trim() !== '' && newEmail.trim() !== '')
  const canSubmit = count > 0 && leavesTicket && recipientOk && !busy

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function handleSplit() {
    if (!order || !canSubmit) return
    const target = targets?.find((t) => t.id === targetId)
    setBusy(true)
    setError(null)
    try {
      const res = await callFunction<SplitResponse>('admin-split-order', {
        auth: true,
        method: 'POST',
        body: {
          order_id: order.id,
          ticket_ids: [...selected],
          target_event_id: targetId || null,
          new_buyer_name: otherRecipient ? newName.trim() : null,
          new_buyer_email: otherRecipient ? newEmail.trim() : null,
          send_email: sendEmail,
        },
      })
      const what = `${res.ticket_count} ${res.ticket_count === 1 ? 'biljett' : 'biljetter'}`
      const where = res.moved
        ? ` och flyttade till ${target?.starts_at ? formatWhen(target.starts_at) : 'den nya speltiden'}`
        : ''
      let mail = ''
      if (res.emails.new === null) {
        mail = ' Inga mejl skickades.'
      } else if (res.emails.new && res.emails.original) {
        mail = ' Uppdaterade biljetter är skickade.'
      } else {
        mail = ' Alla mejl kunde inte skickas - använd "Skicka biljetter igen" på ordrarna.'
      }
      await onSplit(`Ordern är delad: ${what} bröts ut till en ny order${where}.${mail}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte dela ordern.')
    } finally {
      setBusy(false)
    }
  }

  const typeName = (id: string | null) => ticketTypes.find((t) => t.id === id)?.name ?? 'Biljett'

  return (
    <SidePanel
      open={order !== null}
      title="Dela order"
      subtitle={order ? `${order.buyer_name} · ${orderTickets.length} biljetter` : undefined}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap gap-3">
          <button type="button" className="btn-primary" disabled={!canSubmit} onClick={handleSplit}>
            {busy ? 'Delar…' : count > 0 ? `Dela av ${count} ${count === 1 ? 'biljett' : 'biljetter'}` : 'Dela order'}
          </button>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Avbryt
          </button>
        </div>
      }
    >
      {/* SidePanel lägger ingen egen luft runt innehållet. */}
      <div className="p-5 grid gap-6">
        <p className="text-sm text-[var(--text-muted)]">
          De valda biljetterna flyttas till en ny order med samma pris och betalning. Minst en biljett blir kvar på
          den här ordern. Biljetterna behåller sina QR-koder, utom om de flyttas till en annan speltid.
        </p>

        <fieldset>
          <legend className="text-sm font-semibold text-[var(--text)] mb-2">Biljetter att dela av</legend>
          <div className="grid gap-2">
            {orderTickets.map((t) => {
              const usable = t.status === 'valid'
              return (
                <label key={t.id} className={`move-target ${usable ? '' : 'is-disabled'} ${selected.has(t.id) ? 'is-selected' : ''}`}>
                  <input
                    type="checkbox"
                    checked={selected.has(t.id)}
                    disabled={!usable || busy}
                    onChange={() => toggle(t.id)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{typeName(t.ticket_type_id)}</span>
                    <span className="block text-xs text-[var(--text-muted)] font-mono">
                      {t.ticket_code}
                      {usable ? '' : ' · incheckad'}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
          {count > 0 && !leavesTicket && (
            <p className="text-sm text-[var(--warning-ink)] mt-2">
              Minst en biljett måste bli kvar. Vill du flytta alla biljetter, använd "Flytta" i stället.
            </p>
          )}
        </fieldset>

        <fieldset>
          <legend className="text-sm font-semibold text-[var(--text)] mb-2">Speltid för den nya ordern</legend>
          {loadError && <p className="text-sm text-[var(--danger)]">{loadError}</p>}
          <div className="grid gap-2">
            <label className={`move-target ${targetId === '' ? 'is-selected' : ''}`}>
              <input
                type="radio"
                name="split-target"
                checked={targetId === ''}
                disabled={busy}
                onChange={() => setTargetId('')}
              />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold first-letter:uppercase">
                  {event.starts_at ? formatWhen(event.starts_at) : 'Inget datum'}
                </span>
                <span className="block text-xs text-[var(--text-muted)]">Samma speltid – bara dela</span>
              </span>
            </label>
            {targets === null && !loadError && <p className="text-sm text-[var(--text-muted)]">Hämtar speltider…</p>}
            {targets?.map((t) => {
              const free = Math.max(0, t.capacity - t.sold_count)
              const fits = free >= Math.max(1, count)
              return (
                <label key={t.id} className={`move-target ${fits ? '' : 'is-disabled'} ${targetId === t.id ? 'is-selected' : ''}`}>
                  <input
                    type="radio"
                    name="split-target"
                    value={t.id}
                    disabled={!fits || busy}
                    checked={targetId === t.id}
                    onChange={() => setTargetId(t.id)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold first-letter:uppercase">
                      {t.starts_at ? formatWhen(t.starts_at) : 'Inget datum'}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {fits ? `${free} lediga platser` : free === 0 ? 'Slutsålt' : `Bara ${free} lediga platser`}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        </fieldset>

        <fieldset className="grid gap-3">
          <legend className="text-sm font-semibold text-[var(--text)] mb-2">Mottagare</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={otherRecipient}
              disabled={busy}
              onChange={(e) => setOtherRecipient(e.target.checked)}
            />
            Den nya ordern ska till en annan person
          </label>
          {otherRecipient && (
            <div className="grid gap-2">
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Namn"
                className="field text-sm"
                disabled={busy}
              />
              <input
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="E-post"
                className="field text-sm"
                disabled={busy}
              />
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={sendEmail} disabled={busy} onChange={(e) => setSendEmail(e.target.checked)} />
            Mejla uppdaterade biljetter för båda ordrarna
          </label>
        </fieldset>

        {error && (
          <p role="alert" className="text-sm text-[var(--danger)]">
            {error}
          </p>
        )}
      </div>
    </SidePanel>
  )
}

function formatWhen(iso: string): string {
  return formatStockholmDateTimeLocale(iso, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  })
}
