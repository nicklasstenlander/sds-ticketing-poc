import { useState } from 'react'
import { ApiError, callFunction, downloadAdminFile } from '../../lib/functionsApi'
import { formatKr } from '../../lib/formatPrice'
import type { AdminEventRow } from '../../lib/types'

type ExportScope = 'day' | 'range' | 'event' | 'payouts'

// Svaret från export-sales?format=json&scope=payouts ("Stripe-avgifter").
interface PayoutFeesResponse {
  payouts: {
    payout_id: string
    date: string
    payout_ore: number
    purchases_ore: number
    refunds_ore: number
    fees_ore: number
    purchase_count: number
    refund_count: number
  }[]
  totals: { payout_ore: number; purchases_ore: number; refunds_ore: number; fees_ore: number }
  accounts: { fees: string; clearing: string }
  sie_filename: string
  sie_base64: string
}

// Avstämning kräver öret, även på jämna belopp (formatKr tar bort ,00).
function kr2(ore: number): string {
  return (ore / 100).toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function downloadBase64(base64: string, filename: string) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

// Exportknappar för bokföring (CSV och SIE4). Läggs som en egen sektion i
// admin-dashboarden - se supabase/functions/export-sales/index.ts för hur
// filerna byggs (alltid från ordrarnas egen pris/moms-ögonblicksbild, inte
// ticket_types nuvarande värden).
export function ExportSection({ events }: { events: AdminEventRow[] }) {
  const today = new Date().toISOString().slice(0, 10)

  const [scope, setScope] = useState<ExportScope>('day')
  const [date, setDate] = useState(today)
  const [from, setFrom] = useState(today)
  const [to, setTo] = useState(today)
  const [eventId, setEventId] = useState(events[0]?.id ?? '')
  const [downloading, setDownloading] = useState<'csv' | 'sie' | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  // Arkiv (ordern 2026-10-12, DEL 2 punkt 2) - "en rad med antal och
  // summa för uteslutna testordrar" i exportvyn, satt efter varje lyckad
  // nedladdning (null innan första nedladdningen - visa inget förrän
  // något faktiskt laddats ner).
  const [excludedTestNotice, setExcludedTestNotice] = useState<{ count: number; totalOre: number } | null>(null)
  // Stripe-avgifter: sammanställningen visas bredvid filen, och eventuella
  // nekade poster (adjustment, dispute, summafel) listas en per rad.
  const [feesLoading, setFeesLoading] = useState(false)
  const [feesResult, setFeesResult] = useState<PayoutFeesResponse | null>(null)
  const [feesProblems, setFeesProblems] = useState<string[]>([])

  async function handlePayoutFees() {
    if (!from || !to) {
      setExportError('Fyll i period innan export.')
      return
    }
    setFeesLoading(true)
    setExportError(null)
    setFeesProblems([])
    setFeesResult(null)
    try {
      const params = new URLSearchParams({ format: 'json', scope: 'payouts', from, to })
      const res = await callFunction<PayoutFeesResponse>(`export-sales?${params.toString()}`, { auth: true })
      setFeesResult(res)
      downloadBase64(res.sie_base64, res.sie_filename)
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export misslyckades.')
      const details = err instanceof ApiError ? (err.body as { details?: unknown } | null)?.details : null
      if (Array.isArray(details)) setFeesProblems(details.map(String))
    } finally {
      setFeesLoading(false)
    }
  }

  function buildQuery(format: 'csv' | 'sie'): string | null {
    const params = new URLSearchParams({ format, scope })
    if (scope === 'day') {
      if (!date) return null
      params.set('date', date)
    } else if (scope === 'range') {
      if (!from || !to) return null
      params.set('from', from)
      params.set('to', to)
    } else {
      if (!eventId) return null
      params.set('event_id', eventId)
    }
    return `export-sales?${params.toString()}`
  }

  async function handleDownload(format: 'csv' | 'sie') {
    const query = buildQuery(format)
    if (!query) {
      setExportError('Fyll i datum/period/event innan export.')
      return
    }
    setDownloading(format)
    setExportError(null)
    try {
      const result = await downloadAdminFile(query, `forsaljning.${format === 'csv' ? 'csv' : 'se'}`)
      setExcludedTestNotice({ count: result.excludedTestCount, totalOre: result.excludedTestTotalOre })
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export misslyckades.')
    } finally {
      setDownloading(null)
    }
  }

  return (
    <section className="card">
      <h2 className="text-lg font-extrabold mb-2 text-[var(--text)]">Exportera försäljning</h2>
      <p className="text-sm text-[var(--text-muted)] mb-4">
        CSV för kalkylark, SIE4 för bokföring (Fortnox m.fl.). Läser endast betalda ordrar och
        använder alltid priset/momsen som gällde vid köptillfället, inte biljettypens nuvarande
        värden.{' '}
        <strong>Granska den första SIE-filen med en redovisningskonsult innan skarp import.</strong>
      </p>

      <div className="flex flex-wrap gap-4 mb-4 text-sm">
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            checked={scope === 'day'}
            onChange={() => setScope('day')}
          />
          Dagens datum
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            checked={scope === 'range'}
            onChange={() => setScope('range')}
          />
          Period
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            checked={scope === 'event'}
            onChange={() => setScope('event')}
          />
          Helt evenemang
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            checked={scope === 'payouts'}
            onChange={() => setScope('payouts')}
          />
          Stripe-avgifter
        </label>
      </div>

      {scope === 'payouts' && (
        <p className="text-sm text-[var(--text-muted)] mb-4">
          En verifikation per Stripe-utbetalning som kom fram till banken under perioden: avgifterna
          debet avgiftskontot / kredit avräkningskontot, utan moms. Själva utbetalningen bokas av
          bankkopplingen, så filen har ingen rad mot bankkontot. Stäm av bankbokningarna mot
          sammanställningen nedan.
        </p>
      )}

      {scope === 'day' && (
        <div className="mb-4">
          <label className="block">
            <span className="block text-sm font-medium mb-2 text-[var(--text)]">Datum</span>
            <input
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="field"
          />
          </label>
        </div>
      )}

      {(scope === 'range' || scope === 'payouts') && (
        <div className="flex gap-4 mb-4">
          <div>
            <label className="block">
              <span className="block text-sm font-medium mb-2 text-[var(--text)]">Från</span>
              <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="field"
            />
            </label>
          </div>
          <div>
            <label className="block">
              <span className="block text-sm font-medium mb-2 text-[var(--text)]">Till</span>
              <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="field"
            />
            </label>
          </div>
        </div>
      )}

      {scope === 'event' && (
        <div className="mb-4">
          <label className="block">
            <span className="block text-sm font-medium mb-2 text-[var(--text)]">Föreställning</span>
            <select
            value={eventId}
            onChange={(e) => setEventId(e.target.value)}
            className="field"
          >
            {events.length === 0 && <option value="">Inga events</option>}
            {events.map((e) => (
              <option key={e.id} value={e.id}>
                {e.title}
              </option>
            ))}
          </select>
          </label>
        </div>
      )}

      {exportError && <p className="text-[var(--danger)] text-sm mb-3">{exportError}</p>}
      {feesProblems.length > 0 && (
        <ul className="text-[var(--danger)] text-sm mb-3 list-disc pl-5 space-y-1">
          {feesProblems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      {scope === 'payouts' ? (
        <div className="flex flex-wrap gap-3">
          <button type="button" onClick={handlePayoutFees} disabled={feesLoading} className="btn-primary">
            {feesLoading ? 'Hämtar från Stripe…' : 'Ladda ner SIE'}
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-3">
          <button type="button" onClick={() => handleDownload('csv')} disabled={downloading !== null} className="btn-primary">
            {downloading === 'csv' ? 'Laddar ner…' : 'Ladda ner CSV'}
          </button>
          <button type="button" onClick={() => handleDownload('sie')} disabled={downloading !== null} className="btn-secondary">
            {downloading === 'sie' ? 'Laddar ner…' : 'Ladda ner SIE'}
          </button>
        </div>
      )}

      {scope === 'payouts' && feesResult && (
        <div className="mt-4">
          {feesResult.payouts.length === 0 ? (
            <p className="text-sm text-[var(--text-muted)]">Inga utbetalningar kom fram under perioden.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="orders-table">
                <thead>
                  <tr>
                    <th>Utbetalning</th>
                    <th>Datum</th>
                    <th className="text-right">Till bank</th>
                    <th className="text-right">Köp</th>
                    <th className="text-right">Återbetalningar</th>
                    <th className="text-right">Avgifter</th>
                  </tr>
                </thead>
                <tbody>
                  {feesResult.payouts.map((p) => (
                    <tr key={p.payout_id}>
                      <td className="font-mono text-xs">{p.payout_id}</td>
                      <td>{p.date}</td>
                      <td className="text-right tabular-nums">{kr2(p.payout_ore)}</td>
                      <td className="text-right tabular-nums">{kr2(p.purchases_ore)}</td>
                      <td className="text-right tabular-nums">{kr2(p.refunds_ore)}</td>
                      <td className="text-right tabular-nums">{kr2(p.fees_ore)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="font-semibold">
                    <td>Summa</td>
                    <td />
                    <td className="text-right tabular-nums">{kr2(feesResult.totals.payout_ore)}</td>
                    <td className="text-right tabular-nums">{kr2(feesResult.totals.purchases_ore)}</td>
                    <td className="text-right tabular-nums">{kr2(feesResult.totals.refunds_ore)}</td>
                    <td className="text-right tabular-nums">{kr2(feesResult.totals.fees_ore)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
          <p className="mt-2 text-xs text-[var(--text-muted)]">
            Belopp i kronor. Köp − återbetalningar − avgifter = till bank, kontrollerat på öret för varje
            utbetalning. Kontering: debet {feesResult.accounts.fees} / kredit {feesResult.accounts.clearing}.{' '}
            {feesResult.sie_filename} har laddats ner.
          </p>
        </div>
      )}

      {scope !== 'payouts' && excludedTestNotice && (
        <p className="mt-3 text-sm text-[var(--text-muted)]">
          {excludedTestNotice.count === 0
            ? 'Inga arkiverade testordrar uteslutna ur den här exporten.'
            : `${excludedTestNotice.count} arkiverad${excludedTestNotice.count === 1 ? '' : 'e'} testorder${excludedTestNotice.count === 1 ? '' : 'ar'} (${formatKr(excludedTestNotice.totalOre)} kr) uteslutna ur den här exporten.`}
        </p>
      )}
    </section>
  )
}
