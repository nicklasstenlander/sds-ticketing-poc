// export-sales
//
// Admin-skyddad exportfunktion (CSV och SIE4) för bokföring. Läser ENDAST
// betalda ordrar (status = 'paid'), EN RAD PER ORDER_ITEM (Tilläggsordern
// 2026-08-05, "Flera biljettyper i samma köp") - en order med två rader
// (t.ex. 2 Ordinarie + 1 Barn) blir alltså två CSV-rader/momsposter, inte
// en. Använder alltid radens egen pris/moms-ögonblicksbild
// (order_items.unit_price_ore / vat_rate) - ALDRIG ticket_types nuvarande
// värden. Detta är avgörande: ändras en biljettyps pris i efterhand ska
// redan exporterade/bokförda ordrar förbli oförändrade vid en ny export.
//
// Gamla, förkundvagns-ordrar (innan denna ändring) har en backfillad
// order_items-rad (se migrationen 20260106000100_order_items_cart.sql)
// och dyker alltså upp här precis som nya kundvagnsordrar - ingen
// specialhantering behövs.
//
// rabatt_ore visar ORDERNS totala rabatt (orders.discount_amount_ore) på
// varje rad som hör till den ordern - det finns ingen radvis rabattsplit
// i schemat (rabattkoder gäller alltid hela ordern, se Tilläggsordern
// avsnitt 3/7), så samma totalbelopp upprepas om ordern har flera rader.
//
// GET export-sales?format=csv&scope=day&date=2026-01-12
// GET export-sales?format=csv&scope=range&from=2026-01-01&to=2026-01-31
// GET export-sales?format=csv&scope=event&event_id=<uuid>
// GET export-sales?format=sie&scope=...   (samma tre lägen)
// GET export-sales?format=json&scope=payouts&from=2026-11-09&to=2026-12-14
// GET export-sales?format=sie&scope=payouts&from=...&to=...
//
// scope=payouts ("Stripe-avgifter", ordern 2026-12-14): en verifikation per
// Stripe-utbetalning med arrival_date i perioden, debet
// SIE_ACCOUNT_STRIPE_FEES (6570) / kredit SIE_ACCOUNT_CLEARING (1581).
// format=json ger sammanställningen per utbetalning plus SIE-filen
// (base64) i samma svar, så UI:t kan visa tabellen bredvid filen utan att
// hämta från Stripe två gånger. Se stripeFees.ts.
//
// Datumtolkning: "day"/"range" filtrerar på orders.paid_at mot svensk
// midnatt (Europe/Stockholm, med sommar-/vintertid) för angivna datum, och
// SIE-verifikationernas datum är också svenskt datum.
//
// VIKTIGT - SIE-filen: strukturellt korrekt enligt SIE4-skelettet i
// Tilläggsordern, men den FÖRSTA riktiga filen bör granskas av en
// redovisningskonsult innan den importeras skarpt i Fortnox. Se README.md.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, corsHeaders, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { encodeCp437 } from '../_shared/cp437.ts'
import { splitArchivedTestItems } from '../_shared/archiveExport.ts'
import { stockholmWallClockToUtcIso } from '../_shared/stockholmTime.ts'
import { sieRarLine } from '../_shared/fiscalYear.ts'
import { createStripeClient } from '../_shared/stripe.ts'
import { stripeAccountForLinks } from '../_shared/stripeLinks.ts'
import { buildFeesSie, fetchPayoutsWithTransactions, summarizePayout, type PayoutSummary } from './stripeFees.ts'

interface OrderItemRow {
  id: string
  order_id: string
  qty: number
  unit_price_ore: number
  vat_rate: number
  ticket_types: { name: string } | { name: string }[] | null
  orders:
    | {
        id: string
        event_id: string
        paid_at: string
        stripe_session_id: string | null
        discount_amount_ore: number
        archived_reason: string | null
        events: { title: string } | { title: string }[] | null
        discount_codes: { code: string } | { code: string }[] | null
      }
    | {
        id: string
        event_id: string
        paid_at: string
        stripe_session_id: string | null
        discount_amount_ore: number
        archived_reason: string | null
        events: { title: string } | { title: string }[] | null
        discount_codes: { code: string } | { code: string }[] | null
      }[]
    | null
}

interface SaleRow {
  orderId: string
  eventTitle: string
  ticketTypeName: string
  discountCode: string
  discountAmountOre: number
  qty: number
  priceOre: number
  vatRate: number
  paidAt: string
  stripeSessionId: string | null
  bruttoOre: number
  momsOre: number
  nettoOre: number
}

// Konfigurerbar kontoplansmappning för SIE-exporten - INTE hårdkodad i
// bokföringslogiken. Sätts som Supabase secrets/env-variabler om Moon
// Movements riktiga kontoplan skiljer sig från default-värdena nedan (som
// är exempel från Tilläggsordern, inte bekräftade riktiga konton).
// Avräkningskontot läses från SIE_ACCOUNT_CLEARING (1581 sedan december
// 2026), med det äldre namnet SIE_ACCOUNT_RECEIVABLE som reserv. Samma
// konto krediteras av Stripe-avgifterna i scope=payouts.
function accountConfig() {
  return {
    receivable: Deno.env.get('SIE_ACCOUNT_CLEARING') ?? Deno.env.get('SIE_ACCOUNT_RECEIVABLE') ?? '1580',
    stripeFees: Deno.env.get('SIE_ACCOUNT_STRIPE_FEES') ?? '6570',
    revenue: Deno.env.get('SIE_ACCOUNT_REVENUE') ?? '3003',
    vat: {
      6: Deno.env.get('SIE_ACCOUNT_VAT_6') ?? '2631',
      12: Deno.env.get('SIE_ACCOUNT_VAT_12') ?? '2621',
      25: Deno.env.get('SIE_ACCOUNT_VAT_25') ?? '2611',
      0: Deno.env.get('SIE_ACCOUNT_VAT_0') ?? '',
    } as Record<number, string>,
  }
}

function single<T>(rel: T | T[] | null): T | null {
  if (Array.isArray(rel)) return rel[0] ?? null
  return rel
}

// Moms beräknas ur bruttobeloppet (priset kunden faktiskt betalade
// inkluderar moms, precis som Stripe Checkout-priset i create-order gör) -
// inte lagt ovanpå ett nettopris. netto = brutto / (1 + vat/100).
function calcAmounts(bruttoOre: number, vatRate: number) {
  if (vatRate === 0) return { momsOre: 0, nettoOre: bruttoOre }
  const nettoOre = Math.round(bruttoOre / (1 + vatRate / 100))
  const momsOre = bruttoOre - nettoOre
  return { momsOre, nettoOre }
}

function toSaleRows(items: OrderItemRow[]): SaleRow[] {
  const rows = items
    .map((item) => {
      const order = single(item.orders)
      if (!order) return null
      const ticketType = single(item.ticket_types)
      const eventTitle = single(order.events)?.title ?? 'Okänt event'
      const discountCode = single(order.discount_codes)?.code ?? ''

      const bruttoOre = item.unit_price_ore * item.qty
      const { momsOre, nettoOre } = calcAmounts(bruttoOre, item.vat_rate)

      return {
        orderId: order.id,
        eventTitle,
        ticketTypeName: ticketType?.name ?? '-',
        discountCode,
        discountAmountOre: order.discount_amount_ore,
        qty: item.qty,
        priceOre: item.unit_price_ore,
        vatRate: item.vat_rate,
        paidAt: order.paid_at,
        stripeSessionId: order.stripe_session_id,
        bruttoOre,
        momsOre,
        nettoOre,
      } satisfies SaleRow
    })
    .filter((r): r is SaleRow => r !== null)

  rows.sort((a, b) => a.paidAt.localeCompare(b.paidAt))
  return rows
}

function csvEscape(value: string): string {
  if (/[",\n;]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

function oreToKronorString(ore: number): string {
  return (ore / 100).toFixed(2)
}

function buildCsv(rows: SaleRow[]): string {
  const header = [
    'datum',
    'order_id',
    'event',
    'biljettyp',
    'antal',
    'brutto_ore',
    'moms_ore',
    'netto_ore',
    'momssats',
    'rabattkod',
    'rabatt_ore',
    'betalsatt',
    'stripe_session_id',
  ].join(',')

  const lines = rows.map((r) =>
    [
      r.paidAt,
      r.orderId,
      csvEscape(r.eventTitle),
      csvEscape(r.ticketTypeName),
      String(r.qty),
      String(r.bruttoOre),
      String(r.momsOre),
      String(r.nettoOre),
      `${r.vatRate}%`,
      csvEscape(r.discountCode),
      String(r.discountAmountOre),
      'Kort (Stripe)',
      r.stripeSessionId ?? '',
    ].join(','),
  )

  return [header, ...lines].join('\n') + '\n'
}

const stockholmDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function sieDate(iso: string): string {
  // SIE-datum: ÅÅÅÅMMDD i svensk tid (Europe/Stockholm), ingen tid, inget
  // bindestreck. Inte iso.slice(0, 10) - det är UTC-datum.
  return stockholmDateFmt.format(new Date(iso)).replace(/-/g, '')
}

// Svensk midnatt (som UTC-ISO) för ett ÅÅÅÅ-MM-DD-datum, för periodfiltren.
function stockholmMidnightUtcIso(dateStr: string): string {
  return stockholmWallClockToUtcIso(dateStr.slice(0, 10), '00:00') as string
}

function nextDay(dateStr: string): string {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)
}

function sieGenDate(): string {
  return stockholmDateFmt.format(new Date()).replace(/-/g, '')
}

function buildSie(rows: SaleRow[], fallbackDate: string): { ok: true; sie: string } | { ok: false; error: string } {
  const cfg = accountConfig()

  // En verifikation per (dag, betalsätt, momssats), nu på order_items-
  // nivå istället för orders-nivå - en order med blandade momssatser
  // (olika biljettyper med olika moms) fördelas redan korrekt tack vare
  // grupperingen, samma logik som innan bara med fler, mindre rader.
  const groups = new Map<string, SaleRow[]>()
  for (const row of rows) {
    const key = `${sieDate(row.paidAt)}|Stripe|${row.vatRate}`
    const bucket = groups.get(key)
    if (bucket) bucket.push(row)
    else groups.set(key, [row])
  }

  const usedVatRates = new Set(rows.map((r) => r.vatRate))
  const accountLines: string[] = [
    `#KONTO ${cfg.receivable} "Avräkning Stripe"`,
    `#KONTO ${cfg.revenue} "Biljettintäkter"`,
  ]
  for (const vatRate of usedVatRates) {
    if (vatRate === 0) continue
    const acct = cfg.vat[vatRate]
    if (acct) accountLines.push(`#KONTO ${acct} "Utgående moms ${vatRate}%"`)
  }

  // #RAR 0 = bolagets räkenskapsår (_shared/fiscalYear.ts), inte
  // kalenderåren som förekommer. Nollbeloppsgrupperna nedan påverkar inte
  // vilket år filen gäller, bara de verifikationer som faktiskt skrivs.
  const verDates = [...groups.entries()]
    .filter(([, g]) => g.reduce((sum, r) => sum + r.bruttoOre, 0) !== 0)
    .map(([key]) => key.split('|')[0])
  const rar = sieRarLine(verDates, fallbackDate)
  if (!rar.ok) return rar

  const header = [
    '#FLAGGA 0',
    '#PROGRAM "SDS Biljetter" 1.0',
    '#FORMAT PC8',
    `#GEN ${sieGenDate()}`,
    '#SIETYP 4',
    '#FNAMN "Moon Movements AB"',
    rar.line,
    ...accountLines,
  ]

  const verifications: string[] = []
  let serial = 1
  for (const [key, groupRows] of groups) {
    const [date] = key.split('|')
    const brutto = groupRows.reduce((sum, r) => sum + r.bruttoOre, 0)

    // Nollbeloppsgrupper (t.ex. ett gratis testköp, price_ore = 0) ger en
    // helt tom verifikation - balanserar tekniskt (0 = 0), men är bara
    // brus i bokföringen. Hoppa över den gruppen helt i SIE-läget. Gäller
    // INTE CSV-exporten (se buildCsv) - där är nollbelopps-rader en
    // informativ rad, inte en bokföringspost som måste balansera.
    if (brutto === 0) continue

    // Moms räknas per verifikation (en avrundning), inte per rad - annars
    // summerar radavrundningarna till en avvikelse mot momsen på gruppens
    // bruttosumma. CSV-exporten behåller radnivå.
    const vatRate = groupRows[0].vatRate
    const { momsOre: moms, nettoOre: netto } = calcAmounts(brutto, vatRate)
    const vatAccount = cfg.vat[vatRate]

    const transLines = [`#TRANS ${cfg.receivable} {} ${oreToKronorString(brutto)}`]
    transLines.push(`#TRANS ${cfg.revenue} {} ${oreToKronorString(-netto)}`)
    if (moms > 0) {
      if (!vatAccount) {
        console.warn(`Inget konto konfigurerat för momssats ${vatRate}% - momsraden utelämnas ur SIE-filen.`)
      } else {
        transLines.push(`#TRANS ${vatAccount} {} ${oreToKronorString(-moms)}`)
      }
    }

    verifications.push(
      [
        `#VER A ${serial} ${date} "Biljettförsäljning ${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}"`,
        '{',
        ...transLines.map((l) => `  ${l}`),
        '}',
      ].join('\n'),
    )
    serial += 1
  }

  return { ok: true, sie: [...header, '', ...verifications, ''].join('\n') }
}

function isIsoDate(value: string | null): value is string {
  return !!value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

// scope=payouts - "Stripe-avgifter". Se stripeFees.ts för kontrollerna.
async function handlePayouts(url: URL, format: string, organizerId: string): Promise<Response> {
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) {
    return jsonResponse({ error: 'from och to krävs (ÅÅÅÅ-MM-DD) för scope=payouts.' }, 400)
  }

  const supabase = createAdminClient()
  const { data: organizer, error: orgError } = await supabase
    .from('organizers')
    .select('id, payment_mode, stripe_account_id')
    .eq('id', organizerId)
    .single()
  if (orgError || !organizer) {
    return jsonResponse({ error: `Databasfel: ${orgError?.message ?? 'arrangören saknas'}` }, 500)
  }
  // Samma val av Stripe-konto som betalningslänkarna: arrangörens
  // Connect-konto för 'connect', plattformskontot för 'direct' (SDS).
  const stripeAccount = stripeAccountForLinks(organizer)
  if (organizer.payment_mode !== 'direct' && !stripeAccount) {
    return jsonResponse({ error: 'Arrangören har inget anslutet Stripe-konto.' }, 409)
  }

  const fromSec = Math.floor(Date.parse(stockholmMidnightUtcIso(from)) / 1000)
  const toSec = Math.floor(Date.parse(stockholmMidnightUtcIso(nextDay(to))) / 1000)

  let fetched
  try {
    fetched = await fetchPayoutsWithTransactions(createStripeClient(), fromSec, toSec, stripeAccount ?? undefined)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return jsonResponse({ error: `Kunde inte hämta utbetalningar från Stripe: ${message}` }, 502)
  }

  const summaries: PayoutSummary[] = []
  const problems: string[] = []
  for (const { payout, txns } of fetched) {
    const result = summarizePayout(payout, txns)
    if (result.ok) summaries.push(result.summary)
    else problems.push(...result.problems)
  }
  if (problems.length > 0) {
    return jsonResponse(
      { error: 'Exporten nekades: utbetalningarna innehåller poster som inte går att bokföra automatiskt.', details: problems },
      422,
    )
  }
  summaries.sort((a, b) => a.date.localeCompare(b.date) || a.payoutId.localeCompare(b.payoutId))

  const verDates = summaries.filter((s) => s.feesOre !== 0).map((s) => s.date)
  const rar = sieRarLine(verDates, from.replace(/-/g, ''))
  if (!rar.ok) return jsonResponse({ error: rar.error }, 422)

  const cfg = accountConfig()
  const sie = buildFeesSie(summaries, { clearing: cfg.receivable, fees: cfg.stripeFees }, rar.line, sieGenDate())
  const body = encodeCp437(sie)
  const filename = `stripe-avgifter-${from}-${to}.se`

  if (format === 'json') {
    const totals = summaries.reduce(
      (t, s) => ({
        payoutOre: t.payoutOre + s.payoutOre,
        purchasesOre: t.purchasesOre + s.purchasesOre,
        refundsOre: t.refundsOre + s.refundsOre,
        feesOre: t.feesOre + s.feesOre,
      }),
      { payoutOre: 0, purchasesOre: 0, refundsOre: 0, feesOre: 0 },
    )
    return jsonResponse({
      payouts: summaries.map((s) => ({
        payout_id: s.payoutId,
        date: `${s.date.slice(0, 4)}-${s.date.slice(4, 6)}-${s.date.slice(6, 8)}`,
        payout_ore: s.payoutOre,
        purchases_ore: s.purchasesOre,
        refunds_ore: s.refundsOre,
        fees_ore: s.feesOre,
        purchase_count: s.purchaseCount,
        refund_count: s.refundCount,
      })),
      totals: {
        payout_ore: totals.payoutOre,
        purchases_ore: totals.purchasesOre,
        refunds_ore: totals.refundsOre,
        fees_ore: totals.feesOre,
      },
      accounts: { fees: cfg.stripeFees, clearing: cfg.receivable },
      sie_filename: filename,
      sie_base64: base64(body),
    })
  }

  return new Response(body, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  })
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'GET') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  const auth = await resolveOrganizer(req)
  if (!auth) {
    return jsonResponse({ error: 'Ej behörig. Logga in i admin igen.' }, 401)
  }

  const url = new URL(req.url)
  const format = url.searchParams.get('format')
  const scope = url.searchParams.get('scope')

  if (scope === 'payouts') {
    if (format !== 'sie' && format !== 'json') {
      return jsonResponse({ error: 'format måste vara "sie" eller "json" för scope=payouts.' }, 400)
    }
    return handlePayouts(url, format, auth.organizerId)
  }

  if (format !== 'csv' && format !== 'sie') {
    return jsonResponse({ error: 'format måste vara "csv" eller "sie".' }, 400)
  }
  if (scope !== 'day' && scope !== 'range' && scope !== 'event') {
    return jsonResponse({ error: 'scope måste vara "day", "range", "event" eller "payouts".' }, 400)
  }

  const supabase = createAdminClient()

  // order_items är grunden nu (en rad per biljettyp i en order), joinad
  // med orders (!inner så att filtren på status/paid_at/event_id nedan
  // faktiskt begränsar träffmängden, inte bara en efterföljande null-
  // relation) och ticket_types för namnet.
  let query = supabase
    .from('order_items')
    .select(
      'id, order_id, qty, unit_price_ore, vat_rate, ticket_types(name), orders!inner(id, event_id, paid_at, stripe_session_id, status, discount_amount_ore, archived_reason, events!inner(title, organizer_id), discount_codes(code))',
    )
    .eq('orders.status', 'paid')
    .eq('orders.events.organizer_id', auth.organizerId)
    // Demobiljetterna till Apples granskare är ingen försäljning.
    .is('orders.demo_kind', null)

  if (scope === 'day') {
    const date = url.searchParams.get('date')
    if (!date || Number.isNaN(Date.parse(date))) {
      return jsonResponse({ error: 'date krävs (ÅÅÅÅ-MM-DD) för scope=day.' }, 400)
    }
    const start = stockholmMidnightUtcIso(date)
    const end = stockholmMidnightUtcIso(nextDay(date))
    query = query.gte('orders.paid_at', start).lt('orders.paid_at', end)
  } else if (scope === 'range') {
    const from = url.searchParams.get('from')
    const to = url.searchParams.get('to')
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
      return jsonResponse({ error: 'from och to krävs (ÅÅÅÅ-MM-DD) för scope=range.' }, 400)
    }
    const start = stockholmMidnightUtcIso(from)
    const end = stockholmMidnightUtcIso(nextDay(to))
    query = query.gte('orders.paid_at', start).lt('orders.paid_at', end)
  } else {
    const eventId = url.searchParams.get('event_id')
    if (!eventId) {
      return jsonResponse({ error: 'event_id krävs för scope=event.' }, 400)
    }
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('id, organizer_id')
      .eq('id', eventId)
      .maybeSingle()
    if (eventError) return jsonResponse({ error: `Databasfel: ${eventError.message}` }, 500)
    if (!event || event.organizer_id !== auth.organizerId) {
      return jsonResponse({ error: 'Eventet hittades inte.' }, 404)
    }
    query = query.eq('orders.event_id', eventId)
  }

  const { data, error } = await query
  if (error) {
    return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
  }

  // Arkiverade ordrar med orsak 'test' (ordern "Arkiv för ordrar och
  // event" 2026-10-12, DEL 2 punkt 2) utesluts ur bokföringsexporten -
  // se _shared/archiveExport.ts (delad, testad ren funktion). Delar upp
  // FÖRE toSaleRows så en summering av det uteslutna (antal ordrar +
  // belopp) kan skickas tillbaka som headers - UI:t visar det som en
  // rad i exportvyn, se AdminPage.tsx.
  const allItems = (data ?? []) as unknown as OrderItemRow[]
  const { included: includedItems, excludedCount, excludedTotalOre } = splitArchivedTestItems(
    allItems,
    (item) => single(item.orders)?.archived_reason,
    (item) => item.unit_price_ore * item.qty,
    (item) => single(item.orders)?.id ?? item.order_id,
  )

  const rows = toSaleRows(includedItems)
  const extraHeaders = {
    'X-Excluded-Test-Order-Count': String(excludedCount),
    'X-Excluded-Test-Total-Ore': String(excludedTotalOre),
  }

  if (format === 'csv') {
    const csv = buildCsv(rows)
    // UTF-8 med BOM så att Excel (som annars gissar Windows-1252) tolkar
    // åäö rätt vid dubbelklick-öppning.
    const bom = new Uint8Array([0xef, 0xbb, 0xbf])
    const body = new Uint8Array([...bom, ...new TextEncoder().encode(csv)])
    return new Response(body, {
      status: 200,
      headers: {
        ...corsHeaders,
        ...extraHeaders,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="forsaljning-${scope}.csv"`,
      },
    })
  }

  const fallbackDate = (
    url.searchParams.get('date') ?? url.searchParams.get('from') ?? stockholmDateFmt.format(new Date())
  ).replace(/-/g, '')
  const built = buildSie(rows, fallbackDate)
  if (!built.ok) return jsonResponse({ error: built.error }, 422)
  const body = encodeCp437(built.sie)
  return new Response(body, {
    status: 200,
    headers: {
      ...corsHeaders,
      ...extraHeaders,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="forsaljning-${scope}.se"`,
    },
  })
})
