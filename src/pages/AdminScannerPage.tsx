import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { Layout } from '../components/Layout'
import { AdminNav } from '../components/AdminNav'
import { QrCode } from '../components/QrCode'
import { DemoPanel } from '../components/DemoPanel'
import { callFunction } from '../lib/functionsApi'
import { supabase } from '../lib/supabaseClient'
import { getActiveOrganizerId, setActiveOrganizerId } from '../lib/organizerContext'
import { formatStockholmDateTime, utcIsoToStockholmWallClock } from '../lib/stockholmTime'
import { choiceDialog, confirmDialog } from '../lib/confirmDialog'
import type { AdminEventRow } from '../lib/types'

interface OrganizerSummary {
  id: string
  name: string
  is_demo?: boolean
}

interface Invite {
  id: string
  date_from: string
  date_to: string | null
  redeem_until: string
  max_devices: number
  connected_devices: number
}

interface Device {
  id: string
  invite_id: string
  device_name: string
  date_from: string
  date_to: string | null
  connected_at: string
  last_used_at: string | null
  revoked_at: string | null
  status: 'active' | 'expired' | 'revoked'
}

interface AccessResponse {
  invites: Invite[]
  devices: Device[]
}

interface CreatedInvite {
  invite: Invite
  code: string
  url: string
}

type Mode = 'today' | 'show' | 'range' | 'open'

const DEVICE_STATUS: Record<Device['status'], { label: string; badge: string }> = {
  active: { label: 'Ansluten', badge: 'badge-success' },
  expired: { label: 'Utgången', badge: 'badge-neutral' },
  revoked: { label: 'Avstängd', badge: 'badge-neutral' },
}

const stockholmToday = () => utcIsoToStockholmWallClock(new Date().toISOString()).date

// "2026-12-05" är redan en svensk kalenderdag - formateras i UTC så att
// webbläsarens tidszon aldrig kan flytta den till en annan dag.
function formatDay(date: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
    .format(new Date(`${date}T00:00:00Z`))
    .replace(/\./g, '')
}

function formatDays(from: string, to: string | null): string {
  if (!to) return `Tills vidare, från ${formatDay(from)}`
  return from === to ? formatDay(from) : `${formatDay(from)} – ${formatDay(to)}`
}

// Skannertelefoner (Rideau 2.0, fas 1): arrangören skapar en kod för valda
// dagar, telefonen skannar den och får en egen nyckel. Koden finns bara i
// svaret från servern när den skapas - den sparas aldrig här.
export function AdminScannerPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [checkingAuth, setCheckingAuth] = useState(true)
  const [authed, setAuthed] = useState(false)

  const [organizers, setOrganizers] = useState<OrganizerSummary[] | null>(null)
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false)
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null)
  const [orgCheckReady, setOrgCheckReady] = useState(false)

  const [events, setEvents] = useState<AdminEventRow[]>([])
  const [access, setAccess] = useState<AccessResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const today = stockholmToday()
  // "Anslut skanner" på en föreställnings sida länkar hit med ?datum=.
  const requestedDate = searchParams.get('datum')
  const presetDate = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && requestedDate >= today ? requestedDate : null
  const [mode, setMode] = useState<Mode>(presetDate && presetDate !== today ? 'show' : 'today')
  const [showDate, setShowDate] = useState(presetDate ?? '')
  const [rangeFrom, setRangeFrom] = useState(presetDate ?? today)
  const [rangeTo, setRangeTo] = useState(presetDate ?? today)
  const [maxDevices, setMaxDevices] = useState('5')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [created, setCreated] = useState<CreatedInvite | null>(null)
  const createdRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setAuthed(Boolean(data.session))
      setCheckingAuth(false)
    })
  }, [])

  useEffect(() => {
    if (!authed) return
    callFunction<{ organizers: OrganizerSummary[] }>('admin-list-organizers', { auth: true })
      .then((res) => {
        setIsPlatformAdmin(true)
        setOrganizers(res.organizers)
        const stored = getActiveOrganizerId()
        setActiveOrgId(stored && res.organizers.some((o) => o.id === stored) ? stored : null)
      })
      .catch(() => setIsPlatformAdmin(false))
      .finally(() => setOrgCheckReady(true))
  }, [authed])

  const ready = orgCheckReady && (!isPlatformAdmin || Boolean(activeOrgId))

  async function loadAccess() {
    try {
      setAccess(await callFunction<AccessResponse>('admin-scanner-access', { auth: true }))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte hämta telefonerna.')
    }
  }

  useEffect(() => {
    if (!ready) return
    loadAccess()
    // Bara till listan med föreställningsdagar - övriga val fungerar utan.
    callFunction<{ events: AdminEventRow[] }>('admin-events', { auth: true })
      .then((res) => setEvents(res.events))
      .catch(() => setEvents([]))
  }, [ready])

  useEffect(() => {
    if (created) createdRef.current?.focus()
  }, [created])

  // Kommande föreställningsdagar, en rad per dag.
  const showDays = useMemo(() => {
    const days = new Map<string, string[]>()
    for (const event of events) {
      if (event.status !== 'published' || event.archived_at || !event.starts_at) continue
      const date = utcIsoToStockholmWallClock(event.starts_at).date
      if (date < today) continue
      const titles = days.get(date) ?? []
      if (!titles.includes(event.title)) titles.push(event.title)
      days.set(date, titles)
    }
    // Dagen från en föreställnings egen sida ska gå att välja även när
    // föreställningen fortfarande är ett utkast.
    if (presetDate && !days.has(presetDate)) days.set(presetDate, [])
    return [...days].sort(([a], [b]) => a.localeCompare(b))
  }, [events, today, presetDate])

  function selectedDates(): { date_from: string; date_to: string | null } | null {
    if (mode === 'today') return { date_from: today, date_to: today }
    if (mode === 'open') return { date_from: today, date_to: null }
    if (mode === 'show') return showDate ? { date_from: showDate, date_to: showDate } : null
    return rangeFrom && rangeTo ? { date_from: rangeFrom, date_to: rangeTo } : null
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault()
    const dates = selectedDates()
    if (!dates) {
      setCreateError('Välj vilka dagar koden ska gälla.')
      return
    }
    setCreating(true)
    setCreateError(null)
    try {
      setCreated(
        await callFunction<CreatedInvite>('admin-scanner-access', {
          auth: true,
          body: { action: 'create', ...dates, max_devices: Number(maxDevices) },
        }),
      )
      loadAccess()
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Kunde inte skapa koden.')
    } finally {
      setCreating(false)
    }
  }

  async function revoke(message: string, confirmLabel: string, body: Record<string, string>) {
    if (!(await confirmDialog(message, { confirmLabel, danger: true }))) return
    await sendRevoke(body, body.invite_id)
  }

  async function sendRevoke(body: Record<string, string | boolean>, closedInviteId?: string) {
    try {
      await callFunction('admin-scanner-access', { auth: true, body })
      if (body.action === 'revoke_all' || (closedInviteId && closedInviteId === created?.invite.id)) setCreated(null)
      await loadAccess()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kunde inte stänga av.')
    }
  }

  async function revokeDevice(device: Device) {
    const question = `Stänga av ${device.device_name}? Telefonen slutar fungera vid nästa skanning.`
    const body = { action: 'revoke_device', device_id: device.id }
    // Den som har koden kan ansluta på nytt så länge koden gäller.
    if (!access?.invites.some((i) => i.id === device.invite_id)) return revoke(question, 'Stäng av', body)
    const choice = await choiceDialog(
      `${question} Koden den anslöt med gäller fortfarande, så telefonen kan ansluta igen om du inte stänger av koden också. Andra anslutna telefoner påverkas inte.`,
      { confirmLabel: 'Stäng av telefonen och koden', secondaryLabel: 'Bara telefonen', danger: true },
    )
    if (choice === 'confirm') await sendRevoke({ ...body, also_invite: true }, device.invite_id)
    if (choice === 'secondary') await sendRevoke(body)
  }

  // Demokoden visas som alla andra koder, i kortet högst upp.
  async function createDemoCode() {
    setCreated(await callFunction<CreatedInvite>('admin-scanner-access', { auth: true, body: { action: 'create_demo' } }))
    loadAccess()
  }

  function handleSwitchOrganizer(id: string) {
    setActiveOrganizerId(id)
    setActiveOrgId(id)
    window.location.reload()
  }

  function handleLogout() {
    setActiveOrganizerId(null)
    supabase.auth.signOut().then(() => navigate('/admin'))
  }

  if (checkingAuth) return null
  if (!authed) return <Navigate to="/admin" replace />

  const modeOption = (value: Mode, label: string) => (
    <label className="flex items-center gap-3 min-h-[44px]">
      <input type="radio" name="scanner-days" checked={mode === value} onChange={() => setMode(value)} />
      <span>{label}</span>
    </label>
  )

  return (
    <Layout
      wide
      band={
        <>
          <AdminNav
            actions={
              <>
                {isPlatformAdmin && organizers && organizers.length > 0 && (
                  <select
                    value={activeOrgId ?? ''}
                    onChange={(e) => handleSwitchOrganizer(e.target.value)}
                    className="field field-sm"
                    aria-label="Välj workspace"
                  >
                    <option value="">Alla arrangörer</option>
                    {organizers.map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name}
                      </option>
                    ))}
                  </select>
                )}
                <button onClick={handleLogout} className="admin-logout">
                  Logga ut
                </button>
              </>
            }
          />
          <h1 className="page-title mb-2">Skanner</h1>
          <p className="page-lede">Anslut telefonerna som ska skanna biljetter i dörren.</p>
        </>
      }
    >
      {!orgCheckReady && <p className="text-[var(--text-muted)] text-sm">Laddar…</p>}

      {orgCheckReady && !ready && (
        <section className="card">
          <p className="mb-3">Välj ett workspace för att hantera dess telefoner.</p>
          <Link to="/admin/organizers" className="link-accent text-sm">
            Gå till Arrangörer →
          </Link>
        </section>
      )}

      {ready && (
        <div className="flex flex-col gap-8">
          {created ? (
            <section className="card" aria-labelledby="scanner-code-title">
              <h2 id="scanner-code-title" ref={createdRef} tabIndex={-1} className="text-lg font-extrabold mb-4 outline-none">
                Skanna koden med telefonen
              </h2>
              <div className="flex flex-col md:flex-row gap-8 md:items-center">
                <div className="w-full max-w-[340px] shrink-0">
                  <QrCode value={created.url} label="QR-kod för att ansluta en telefon" />
                </div>
                <div className="flex flex-col gap-4 min-w-0">
                  <p className="font-mono font-bold text-3xl sm:text-5xl whitespace-nowrap">{created.code}</p>
                  <p className="font-semibold">Öppna Rideau-appen → Anslut skanner</p>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                    <dt className="text-[var(--text-muted)]">Gäller</dt>
                    <dd>{formatDays(created.invite.date_from, created.invite.date_to)}</dd>
                    <dt className="text-[var(--text-muted)]">Anslut senast</dt>
                    <dd>{formatStockholmDateTime(created.invite.redeem_until)}</dd>
                    <dt className="text-[var(--text-muted)]">Antal telefoner</dt>
                    <dd>Högst {created.invite.max_devices}</dd>
                  </dl>
                  <p className="text-sm">
                    <strong>Koden kan inte visas igen</strong> när du lämnar sidan. Behöver du den senare skapar du en ny.
                  </p>
                  <div>
                    <button type="button" className="btn-secondary" onClick={() => setCreated(null)}>
                      Klar
                    </button>
                  </div>
                </div>
              </div>
            </section>
          ) : (
            <form className="card max-w-xl" onSubmit={handleCreate}>
              <h2 className="text-lg font-extrabold mb-3">Anslut skanner</h2>
              <fieldset>
                <legend className="text-sm text-[var(--text-muted)] mb-1">Vilka dagar ska telefonen kunna skanna?</legend>
                {modeOption('today', `I dag, ${formatDay(today)}`)}
                {showDays.length > 0 && modeOption('show', 'En föreställningsdag')}
                {mode === 'show' && showDays.length > 0 && (
                  <select
                    className="field mb-2"
                    aria-label="Föreställningsdag"
                    value={showDate}
                    onChange={(e) => setShowDate(e.target.value)}
                  >
                    <option value="">Välj dag</option>
                    {showDays.map(([date, titles]) => (
                      <option key={date} value={date}>
                        {[formatDay(date), titles.join(', ')].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                  </select>
                )}
                {modeOption('range', 'Eget intervall')}
                {mode === 'range' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-2">
                    <label className="text-sm">
                      Från
                      <input type="date" className="field" required value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)} />
                    </label>
                    <label className="text-sm">
                      Till
                      <input
                        type="date"
                        className="field"
                        required
                        min={rangeFrom > today ? rangeFrom : today}
                        value={rangeTo}
                        onChange={(e) => setRangeTo(e.target.value)}
                      />
                    </label>
                  </div>
                )}
                {modeOption('open', 'Tills vidare (fast personal)')}
              </fieldset>
              <label className="block text-sm mt-3">
                Högsta antal telefoner
                <input
                  type="number"
                  min={1}
                  max={50}
                  required
                  className="field"
                  value={maxDevices}
                  onChange={(e) => setMaxDevices(e.target.value)}
                />
              </label>
              {createError && (
                <p role="alert" className="text-[var(--danger)] text-sm mt-3">
                  {createError}
                </p>
              )}
              <button type="submit" className="btn-primary mt-4" disabled={creating}>
                {creating ? 'Skapar kod…' : 'Skapa kod'}
              </button>
            </form>
          )}

          {error && (
            <p role="alert" className="text-[var(--danger)] text-sm">
              {error}
            </p>
          )}

          <section>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <h2 className="text-lg font-extrabold">Telefoner</h2>
              {access && (access.invites.length > 0 || access.devices.some((d) => d.status === 'active')) && (
                <button
                  type="button"
                  className="admin-action-btn admin-action-btn-danger"
                  onClick={() =>
                    revoke(
                      'Stänga av alla telefoner och koder? Ingen av dem fungerar vid nästa skanning, och nya koder behövs för att ansluta igen.',
                      'Stäng av alla',
                      { action: 'revoke_all' },
                    )
                  }
                >
                  Stäng av alla
                </button>
              )}
            </div>
            {!access && !error && <p className="text-[var(--text-muted)] text-sm">Laddar…</p>}
            {access && access.devices.length === 0 && (
              <p className="text-[var(--text-muted)]">Inga telefoner är anslutna ännu.</p>
            )}
            {access && access.devices.length > 0 && (
              <ul className="flex flex-col gap-3">
                {access.devices.map((device) => (
                  <li key={device.id} className="card flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-bold break-words">
                        {device.device_name}{' '}
                        <span className={`badge ${DEVICE_STATUS[device.status].badge}`}>{DEVICE_STATUS[device.status].label}</span>
                      </p>
                      <p className="text-sm text-[var(--text-muted)]">
                        {formatDays(device.date_from, device.date_to)} ·{' '}
                        {device.last_used_at ? `Senast använd ${formatStockholmDateTime(device.last_used_at)}` : 'Inte använd ännu'}
                      </p>
                    </div>
                    {device.status === 'active' && (
                      <button type="button" className="admin-action-btn admin-action-btn-danger" onClick={() => revokeDevice(device)}>
                        Stäng av
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {access && access.invites.length > 0 && (
            <section>
              <h2 className="text-lg font-extrabold mb-1">Koder som gäller</h2>
              <p className="text-sm text-[var(--text-muted)] mb-3">
                Att stänga av en kod påverkar inte telefoner som redan är anslutna.
              </p>
              <ul className="flex flex-col gap-3">
                {access.invites.map((invite) => (
                  <li key={invite.id} className="card flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="font-bold">{formatDays(invite.date_from, invite.date_to)}</p>
                      <p className="text-sm text-[var(--text-muted)]">
                        {invite.connected_devices} av {invite.max_devices} telefoner · Anslut senast{' '}
                        {formatStockholmDateTime(invite.redeem_until)}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="admin-action-btn admin-action-btn-danger"
                      onClick={() =>
                        revoke('Stänga av koden? Inga fler telefoner kan ansluta med den.', 'Stäng av', {
                          action: 'revoke_invite',
                          invite_id: invite.id,
                        })
                      }
                    >
                      Stäng av kod
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {isPlatformAdmin && organizers?.find((o) => o.id === activeOrgId)?.is_demo && (
            <DemoPanel onCreateCode={createDemoCode} />
          )}
        </div>
      )}
    </Layout>
  )
}
