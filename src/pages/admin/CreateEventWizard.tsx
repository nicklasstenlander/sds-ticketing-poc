import { useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { callFunction } from '../../lib/functionsApi'
import type { EventRow } from '../../lib/types'
import { categoryLabel } from '../../../supabase/functions/_shared/eventCategories.ts'
import { EventDetailsFields } from './EventDetailsFields'
import { stockholmWallClockToUtcIso, formatStockholmDateTime } from '../../lib/stockholmTime'

interface CreateEventResponse {
  event: EventRow
}

const VAT_OPTIONS = [
  { value: 6, label: '6 % (standard, scenframträdande)' },
  { value: 12, label: '12 %' },
  { value: 25, label: '25 %' },
  { value: 0, label: '0 %' },
]

interface DraftTicketType {
  key: number
  name: string
  priceKr: number
  vatRate: number
}

let nextKey = 1
function newTicketType(overrides: Partial<DraftTicketType> = {}): DraftTicketType {
  return { key: nextKey++, name: '', priceKr: 295, vatRate: 6, ...overrides }
}

// 3-stegs skapandeflöde för nya event, enligt ScenPass-designmockupen
// (avsnitt 4), uppdaterat för biljettyper (Tilläggsordern avsnitt 5) och
// den delade kapacitetspoolen (rättelseordern 2026-08-05). Platsantalet
// är EN gemensam pott för hela eventet (steg 1, tillsammans med
// datum/plats) - biljettyperna i steg 2 "Lägg till biljetter" har bara
// namn/pris/moms, ingen egen kapacitet. Publicera-steget skapar eventet
// som draft (med capacity), skapar varje biljettyp, och publicerar sist -
// misslyckas något steg efter att eventet redan skapats stannar det kvar
// som draft (syns i admin-listan, kan färdigställas/publiceras manuellt
// därifrån) istället för att tyst försvinna.
export function CreateEventWizard({
  defaultCity,
  citySuggestions,
  onCreated,
  onClose,
}: {
  // Orten på arrangörens senast skapade event, '' om ingen finns.
  defaultCity: string
  citySuggestions: string[]
  onCreated: () => void
  onClose: () => void
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [published, setPublished] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [title, setTitle] = useState('')
  const [venue, setVenue] = useState('')
  const [category, setCategory] = useState('')
  // null = orört, då visas arrangörens senaste ort.
  const [cityInput, setCityInput] = useState<string | null>(null)
  const city = cityInput ?? defaultCity
  const [familyFriendly, setFamilyFriendly] = useState(false)
  const [date, setDate] = useState('')
  const [time, setTime] = useState('')
  const [capacity, setCapacity] = useState(150)
  // Schemalagt biljettsläpp (ordern 2026-10-03). 'direct' = dagens
  // beteende (sales_open_at null). Datum/tid tolkas ALLTID som
  // Europe/Stockholm, oavsett webbläsarens egen tidszon (se
  // stockholmTime.ts) - till skillnad från starts_at ovan, som skickas
  // naivt (en redan existerande avvikelse den här ordern inte bad om att
  // fixa, se rapporten).
  const [releaseMode, setReleaseMode] = useState<'direct' | 'scheduled'>('direct')
  const [salesOpenDate, setSalesOpenDate] = useState('')
  const [salesOpenTime, setSalesOpenTime] = useState('')
  const [ticketTypes, setTicketTypes] = useState<DraftTicketType[]>([newTicketType({ name: 'Ordinarie' })])

  const steps = [
    { num: 1, label: 'Skapa föreställning' },
    { num: 2, label: 'Lägg till biljetter' },
    { num: 3, label: 'Publicera' },
  ]

  function resetFields() {
    setTitle('')
    setVenue('')
    setCategory('')
    setCityInput(null)
    setFamilyFriendly(false)
    setDate('')
    setTime('')
    setCapacity(150)
    setTicketTypes([newTicketType({ name: 'Ordinarie' })])
    setReleaseMode('direct')
    setSalesOpenDate('')
    setSalesOpenTime('')
    setError(null)
  }

  function startAnother() {
    resetFields()
    setStep(1)
    setPublished(false)
  }

  const step1Valid =
    title.trim().length > 0 &&
    category !== '' &&
    city.trim().length > 0 &&
    date.length > 0 &&
    time.length > 0 &&
    capacity >= 1 &&
    (releaseMode === 'direct' || (salesOpenDate.length > 0 && salesOpenTime.length > 0))
  const step2Valid =
    ticketTypes.length > 0 && ticketTypes.every((t) => t.name.trim().length > 0 && t.priceKr >= 0)

  function goNext(e?: FormEvent) {
    e?.preventDefault()
    setStep((s) => (s < 3 ? ((s + 1) as 1 | 2 | 3) : s))
  }
  function goBack() {
    setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3) : s))
  }

  function updateTicketType(key: number, patch: Partial<DraftTicketType>) {
    setTicketTypes((types) => types.map((t) => (t.key === key ? { ...t, ...patch } : t)))
  }
  function addTicketType() {
    setTicketTypes((types) => [...types, newTicketType({ name: '' })])
  }
  function removeTicketType(key: number) {
    setTicketTypes((types) => (types.length > 1 ? types.filter((t) => t.key !== key) : types))
  }

  async function handlePublish() {
    setSubmitting(true)
    setError(null)
    try {
      // steg 1b (2026-10-03): date/time ANGES i Europe/Stockholm - samma
      // konvertering som sales_open_at redan använder, inte en naiv
      // `new Date(...)` (som tidigare tolkades i webbläsarens egen
      // tidszon och sedan AV SERVERN i Edge Function-runtimens UTC).
      const startsAt = stockholmWallClockToUtcIso(date, time)
      if (!startsAt) {
        setError('Ogiltigt datum/tid.')
        setSubmitting(false)
        return
      }
      const salesOpenAt =
        releaseMode === 'scheduled' ? stockholmWallClockToUtcIso(salesOpenDate, salesOpenTime) : null
      const { event } = await callFunction<CreateEventResponse>('admin-create-event', {
        auth: true,
        method: 'POST',
        body: {
          title,
          venue,
          starts_at: startsAt,
          capacity,
          sales_open_at: salesOpenAt,
          category,
          city,
          family_friendly: familyFriendly,
        },
      })

      for (const t of ticketTypes) {
        await callFunction('admin-ticket-types', {
          auth: true,
          method: 'POST',
          body: {
            action: 'create',
            event_id: event.id,
            name: t.name,
            price_ore: Math.round(t.priceKr * 100),
            vat_rate: t.vatRate,
          },
        })
      }

      await callFunction('admin-update-event', {
        auth: true,
        method: 'POST',
        body: { event_id: event.id, status: 'published' },
      })

      setPublished(true)
      onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte publicera eventet.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="card">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-lg font-extrabold text-[var(--text)]">Nytt event</h2>
        <button type="button" onClick={onClose} className="text-sm text-[var(--text-muted)] hover:text-[var(--text)]">
          Avbryt
        </button>
      </div>

      {/* Stegindikator - tre cirklar med nummer, ifylld = klar/aktiv. */}
      <div className="flex items-center gap-2 mb-8">
        {steps.map((s) => {
          const active = s.num === step
          const done = s.num < step
          return (
            <div key={s.num} className="flex items-center gap-2.5 flex-1">
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0"
                style={{
                  backgroundColor: active || done ? 'var(--accent)' : 'var(--accent-soft)',
                  color: active || done ? 'var(--accent-text)' : 'var(--text-muted)',
                }}
              >
                {done ? '✓' : s.num}
              </div>
              <div
                className="text-xs font-semibold"
                style={{ color: active ? 'var(--text)' : 'var(--text-muted)' }}
              >
                {s.label}
              </div>
            </div>
          )
        })}
      </div>

      {step === 1 && (
        <form onSubmit={goNext} className="space-y-4">
          <div>
            <label className="block">
              <span className="block text-sm font-medium mb-2 text-[var(--text)]">Titel</span>
              <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="t.ex. Sommargalan"
              className="field"
              autoFocus
            />
            </label>
          </div>
          <div>
            <label className="block">
              <span className="block text-sm font-medium mb-2 text-[var(--text)]">Plats</span>
              <input
              value={venue}
              onChange={(e) => setVenue(e.target.value)}
              placeholder="t.ex. Aulan"
              className="field"
            />
            </label>
          </div>
          <EventDetailsFields
            required
            value={{ category, city, familyFriendly }}
            onChange={(patch) => {
              if (patch.category !== undefined) setCategory(patch.category)
              if (patch.city !== undefined) setCityInput(patch.city)
              if (patch.familyFriendly !== undefined) setFamilyFriendly(patch.familyFriendly)
            }}
            citySuggestions={citySuggestions}
          />
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block">
                <span className="block text-sm font-medium mb-2 text-[var(--text)]">Datum</span>
                <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} className="field" />
              </label>
            </div>
            <div>
              <label className="block">
                <span className="block text-sm font-medium mb-2 text-[var(--text)]">Tid</span>
                <input type="time" required value={time} onChange={(e) => setTime(e.target.value)} className="field" />
              </label>
            </div>
          </div>
          <div>
            <label className="block">
              <span className="block text-sm font-medium mb-2 text-[var(--text)]">Platsantal</span>
              <input
              type="number"
              min={1}
              required
              value={capacity}
              onChange={(e) => setCapacity(Number(e.target.value))}
              className="field"
            />
            </label>
            <p className="text-xs text-[var(--text-muted)] mt-1">
              Lokalens totala platser - en delad pott som alla biljettyper i steg 2 tar från.
            </p>
          </div>

          {/* Schemalagt biljettsläpp (ordern 2026-10-03). */}
          <div>
            <div className="block text-sm font-medium mb-2 text-[var(--text)]" id="grp-release">Släpp biljetter</div>
            <div className="flex gap-4 mb-3">
              <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                <input
                  type="radio"
                  name="release-mode"
                  checked={releaseMode === 'direct'}
                  onChange={() => setReleaseMode('direct')}
                />
                Direkt när eventet publiceras
              </label>
              <label className="flex items-center gap-2 text-sm text-[var(--text)]">
                <input
                  type="radio"
                  name="release-mode"
                  checked={releaseMode === 'scheduled'}
                  onChange={() => setReleaseMode('scheduled')}
                />
                Vid ett senare tillfälle
              </label>
            </div>
            {releaseMode === 'scheduled' && (
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block">
                    <span className="block text-xs font-medium mb-1 text-[var(--text-muted)]">Datum</span>
                    <input
                    type="date"
                    required
                    value={salesOpenDate}
                    onChange={(e) => setSalesOpenDate(e.target.value)}
                    className="field"
                  />
                  </label>
                </div>
                <div>
                  <label className="block">
                    <span className="block text-xs font-medium mb-1 text-[var(--text-muted)]">Tid</span>
                    <input
                    type="time"
                    required
                    value={salesOpenTime}
                    onChange={(e) => setSalesOpenTime(e.target.value)}
                    className="field"
                  />
                  </label>
                </div>
              </div>
            )}
            <p className="text-xs text-[var(--text-muted)] mt-2">
              Eventet syns på sajten och i inbäddningar före släppet, men går inte att köpa. Redan sålda
              biljetter påverkas inte.
            </p>
          </div>

          <button type="submit" disabled={!step1Valid} className="btn-primary w-full">
            Fortsätt
          </button>
        </form>
      )}

      {step === 2 && (
        <div className="space-y-6">
          {ticketTypes.map((t, i) => (
            <div key={t.key} className="border border-[var(--border)] rounded-[var(--radius-sm)] p-4 space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-[var(--text)]">Biljettyp {i + 1}</span>
                {ticketTypes.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeTicketType(t.key)}
                    className="text-xs text-[var(--danger)] hover:underline underline"
                  >
                    Ta bort
                  </button>
                )}
              </div>
              <div>
                <label className="block">
                  <span className="block text-sm font-medium mb-2 text-[var(--text)]">Namn</span>
                  <input
                  required
                  value={t.name}
                  onChange={(e) => updateTicketType(t.key, { name: e.target.value })}
                  placeholder="t.ex. Ordinarie, Barn, Student"
                  className="field"
                />
                </label>
              </div>
              <div>
                <label className="block">
                  <span className="block text-sm font-medium mb-2 text-[var(--text)]">Pris (kr)</span>
                  <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={t.priceKr}
                  onChange={(e) => updateTicketType(t.key, { priceKr: Number(e.target.value) })}
                  className="field"
                />
                </label>
              </div>
              <div>
                <label className="block">
                  <span className="block text-sm font-medium mb-2 text-[var(--text)]">Momssats</span>
                  <select
                  value={t.vatRate}
                  onChange={(e) => updateTicketType(t.key, { vatRate: Number(e.target.value) })}
                  className="field"
                >
                  {VAT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                </label>
              </div>
            </div>
          ))}

          <button type="button" onClick={addTicketType} className="text-sm link-accent">
            + Lägg till en biljettyp till
          </button>

          <div className="flex gap-3">
            <button type="button" onClick={goBack} className="btn-secondary flex-1">
              Tillbaka
            </button>
            <button type="button" onClick={() => goNext()} disabled={!step2Valid} className="btn-primary flex-[2]">
              Fortsätt
            </button>
          </div>
        </div>
      )}

      {step === 3 && !published && (
        <div className="space-y-4">
          <div className="flex flex-col">
            {[
              ['Titel', title],
              ['Plats', venue || '–'],
              ['Kategori', categoryLabel(category) ?? '–'],
              ['Ort', city.trim()],
              ['Passar barn', familyFriendly ? 'Ja' : 'Nej'],
              ['Datum', `${date} ${time}`],
              ['Platsantal', String(capacity)],
              [
                'Släpp biljetter',
                releaseMode === 'direct'
                  ? 'Direkt'
                  : salesOpenDate && salesOpenTime
                    ? (() => {
                        const iso = stockholmWallClockToUtcIso(salesOpenDate, salesOpenTime)
                        return iso ? formatStockholmDateTime(iso) : '–'
                      })()
                    : '–',
              ],
            ].map(([label, value]) => (
              <div
                key={label}
                className="flex justify-between py-2.5 text-sm border-b border-[var(--border)] last:border-b-0"
              >
                <span className="text-[var(--text-muted)]">{label}</span>
                <span className="font-semibold text-[var(--text)]">{value}</span>
              </div>
            ))}
          </div>
          <div className="space-y-1">
            <div className="text-sm text-[var(--text-muted)] mb-1">Biljettyper</div>
            {ticketTypes.map((t) => (
              <div key={t.key} className="flex justify-between py-1.5 text-sm">
                <span className="text-[var(--text)]">{t.name}</span>
                <span className="font-semibold text-[var(--text)]">
                  {t.priceKr.toLocaleString('sv-SE', { minimumFractionDigits: 2 })} kr (moms {t.vatRate}%)
                </span>
              </div>
            ))}
          </div>
          {error && (
            <p className="text-[var(--danger)] text-sm">
              {error}
              {error.includes('Stripe') && (
                <>
                  {' '}
                  <Link to="/admin/stripe-installning" className="underline">
                    Gå till Betalningar →
                  </Link>
                </>
              )}
            </p>
          )}
          <div className="flex gap-3 mt-2">
            <button type="button" onClick={goBack} disabled={submitting} className="btn-secondary flex-1">
              Tillbaka
            </button>
            <button type="button" onClick={handlePublish} disabled={submitting} className="btn-primary flex-[2]">
              {submitting ? 'Publicerar…' : 'Publicera'}
            </button>
          </div>
        </div>
      )}

      {step === 3 && published && (
        <div className="text-center py-4">
          <div
            className="w-14 h-14 rounded-full flex items-center justify-center mx-auto mb-5 text-2xl"
            style={{ backgroundColor: 'var(--success-soft)', color: 'var(--success)' }}
          >
            ✓
          </div>
          <h3 className="font-extrabold text-lg mb-2 text-[var(--text)]">Föreställningen är publicerad.</h3>
          <p className="text-[var(--text-muted)] text-sm mb-6">{title} syns nu på köpsidan.</p>
          <div className="flex gap-3 justify-center">
            <button type="button" onClick={startAnother} className="btn-secondary">
              Skapa en till
            </button>
            <button type="button" onClick={onClose} className="btn-primary">
              Klar
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
