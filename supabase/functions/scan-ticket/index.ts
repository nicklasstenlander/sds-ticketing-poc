// scan-ticket
//
// Anropas av den framtida iOS-scanner-appen när en QR-kod skannas.
// Servern är den enda källan till sanning - klienten (iOS-appen) ska ALDRIG
// avgöra själv om en biljett är giltig, den bara visar det resultat denna
// funktion returnerar. Autentiseras med telefonens egen nyckel, eller under
// övergången den delade SCANNER_BEARER_TOKEN - se _shared/scannerAuth.ts.
//
// Med telefonens egen nyckel (2026-12-22) gäller dessutom:
//   - event_id är obligatoriskt och måste höra till arrangören och nyckelns
//     datum, annars 403 EVENT_NOT_ALLOWED
//   - en biljett från en annan arrangör ger exakt samma svar som en okänd kod
//   - fel dag ger result "invalid" med reason "not_today", utan incheckning
// Nyckeln kontrolleras PARALLELLT med uppslagen, så att kön i dörren inte
// blir långsammare. Inget lämnas ut och inget skrivs innan den är godkänd.
//
// Request:  { ticket_code: string, device?: string, event_id?: string }
// Response: { result: "ok" | "duplicate" | "invalid",
//              holder_name: string | null,
//              event_title: string | null,
//              ticket_type: string | null,
//              ticket_is_free: boolean | null,
//              order_summary: { name: string, qty: number }[] | null,
//              checked_in_at: string | null,
//              message: string | null,
//              group_size: number | null,
//              group_remaining: number | null,
//              reason: "wrong_event" | "not_today" | null,
//              ticket_event_id: string | null,
//              ticket_event_starts_at: string | null }
//
// "reason"/"ticket_event_id"/"ticket_event_starts_at" (2026-12-22) - TRE
// NYA, ADDITIVA fält, alltid med (null när de inte används). Sätts bara
// när biljetten gäller en annan föreställning än den som är vald i appen,
// så att appen kan erbjuda byte utan att tolka texten i "message".
// "result" är fortfarande "invalid" - ett fjärde värde hade fått dagens
// app att visa ett avkodningsfel. I ticket_scans.result loggas däremot
// 'wrong_event' för det här fallet.
//
// "group_size"/"group_remaining" ("Släpp in hela gruppen", 2026-12-07) -
// TVÅ NYA, ADDITIVA fält, alltid med (null när de inte används, dvs för
// allt utom ok/duplicate). group_size = antal biljetter i samma order PÅ
// SAMMA EVENT som inte är void; group_remaining = hur många av dem som
// fortfarande är 'valid' EFTER den här skanningen. Befintliga fält och
// result ändras inte - gamla appversioner ignorerar de nya nycklarna.
//
// En 'duplicate' för en biljett som checkats in via admit-group får
// message "Insläppt med gruppen kl HH:MM" (se admit-group/index.ts), så
// personalen ser att en eftersläntrare faktiskt släpptes in med gruppen.
//
// "message" (ordern "Före försäljning" 2026-10-05, 1.2) är ETT NYTT,
// ADDITIVT fält - inget nytt "result"-värde läggs till (IOS_HANDOFF.md
// dokumenterar bara ok/duplicate/invalid, och appen färgkodar på exakt
// dessa tre). Fältet är alltid med i svaret (null när det inte används),
// så formen är förutsägbar. Används för att förklara VARFÖR en biljett
// avvisas (inställt event, eller - se nedan - fel föreställning) - en
// vanlig Swift Codable-struct ignorerar okända/extra JSON-nycklar som
// standard, så detta BÖR inte kräva en app-ändring, men det är inte
// verifierat mot den faktiska iOS-koden (som inte finns i det här
// repot) - flaggat i rapporten till Nicklas, inte antaget.
//
// "event_id" (ordern "Skannern ska veta vilken föreställning den
// släpper in till" 2026-10-06, A1) - VALFRITT fält, bakåtkompatibelt:
// saknas det (gamla appversioner) är beteendet EXAKT som innan denna
// order. Skickas det och skiljer sig från biljettens eget event, avvisas
// biljetten ("invalid") med en förklarande "message" - UTAN att checka
// in den eller avslöja om den redan är incheckad (se
// determineScanOutcome.ts för den fullständiga kontrollordningen).
//
// "ticket_type"/"ticket_is_free"/"order_summary" (ordern "Skannern ska
// visa vilken typ av biljett som skannas" 2026-10-07, A2) - TRE NYA,
// ADDITIVA fält, alltid med i svaret (null när de inte används). Fylls i
// för alla svar där biljetten faktiskt hittades i databasen OCH
// determineScanOutcome satte showTicketType=true (dvs INTE "inställt
// event" eller "fel föreställning" - se determineScanOutcome.ts). En
// biljett utan ticket_type_id (bör inte förekomma längre, se
// migrationen 20261007000000) ger ticket_type=null, ticket_is_free=null,
// men kan ändå ha order_summary (köpets sammansättning är oberoende av
// just DEN HÄR biljettraden). "ticket_is_free" använder order_items.
// list_price_ore (radens pris FÖRE en ev. rabattkod, migrationen
// 20261007000100) - INTE unit_price_ore (det rabatterade priset) och
// INTE typens nuvarande pris. Den faktiska beräkningen ligger i
// buildTicketTypeInfo (determineScanOutcome.ts), ren och testbar utan
// DB-åtkomst - se dess filkommentar för varför unit_price_ore inte
// duger (en vuxenbiljett med en 100%-kod skulle annars se ut som en
// genuint gratis biljettyp). Inga personuppgifter i något av de tre
// fälten.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { eventNotAllowedResponse, resolveScanner, scannerCredentialKind } from '../_shared/scannerAuth.ts'
import { isCheckinOpen, isEventInRange } from '../_shared/scannerRules.ts'
import {
  buildReasonFields,
  buildTicketTypeInfo,
  computeGroupCounts,
  determineScanOutcome,
  groupAdmitMessage,
  scanLogResult,
  type OrderItemForScan,
} from './determineScanOutcome.ts'

/** PostgREST kan ge en inbäddad relation som objekt eller array beroende
 * på version/frågeform - samma normalisering som stripe-webhook/index.ts
 * egna `single()`, men inte delad därifrån (den är inte exporterad, och
 * de två funktionerna har inget annat gemensamt beroende värt att skapa). */
function single<T>(rel: T | T[] | null | undefined): T | null {
  if (Array.isArray(rel)) return rel[0] ?? null
  return rel ?? null
}

type TicketStatus = 'valid' | 'checked_in' | 'void'

interface ScanBody {
  ticket_code?: string
  device?: string
  event_id?: string
}

// Löst UUID-format (vilken version som helst) - bara till för att ge ett
// tydligt 400-fel på uppenbart trasig indata innan vi ens frågar
// databasen, inte en strikt RFC-validering.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function readInput(
  req: Request,
): Promise<Response | { ticketCode: string; device: string; requestedEventId: string | null }> {
  let body: ScanBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }

  const ticketCode = (body.ticket_code ?? '').trim().toUpperCase()
  const device = (body.device ?? 'okänd enhet').trim()
  const requestedEventIdRaw = body.event_id?.trim()

  if (!ticketCode) {
    return jsonResponse({ error: 'ticket_code krävs.' }, 400)
  }

  // event_id är valfritt för den delade token (bakåtkompatibelt, se
  // filkommentaren), men om det skickas måste det se ut som ett UUID -
  // annars ett tydligt 400 istället för att tyst behandlas som "inget
  // event_id skickat".
  if (requestedEventIdRaw && !UUID_PATTERN.test(requestedEventIdRaw)) {
    return jsonResponse({ error: 'event_id måste vara ett giltigt UUID.' }, 400)
  }
  return { ticketCode, device, requestedEventId: requestedEventIdRaw || null }
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  // Okänd nyckel nekas direkt, utan databasanrop. En telefons nyckel slås
  // upp i databasen: starta det nu och invänta svaret först när uppslagen
  // nedan också är igång.
  const credentialKind = scannerCredentialKind(req)
  const scannerPromise = resolveScanner(req)
  if (credentialKind !== 'device') {
    const auth = await scannerPromise
    if (!auth.ok) return auth.response
  }

  const input = await readInput(req)
  if (input instanceof Response) {
    // En ogiltig nyckel ska märkas även när indata är fel.
    const auth = await scannerPromise
    return auth.ok ? input : auth.response
  }
  const { ticketCode, device, requestedEventId } = input

  const supabase = createAdminClient()

  const [auth, { data: ticketRow, error: ticketError }, requestedEventRes] = await Promise.all([
    scannerPromise,
    supabase
      .from('tickets')
      .select(
        'id, holder_name, status, checked_in_at, event_id, order_id, ticket_type_id, events(title, status, starts_at, archived_at, organizer_id), orders(archived_at, status)',
      )
      .eq('ticket_code', ticketCode)
      .maybeSingle(),
    credentialKind === 'device' && requestedEventId
      ? supabase.from('events').select('organizer_id, starts_at').eq('id', requestedEventId).maybeSingle()
      : Promise.resolve(null),
  ])
  if (!auth.ok) return auth.response
  const scanner = auth.scanner

  if (scanner.kind === 'device') {
    if (requestedEventRes?.error) {
      return jsonResponse({ error: `Databasfel: ${requestedEventRes.error.message}` }, 500)
    }
    const requestedEvent = requestedEventRes?.data
    if (
      !requestedEvent ||
      requestedEvent.organizer_id !== scanner.organizerId ||
      !isEventInRange(requestedEvent.starts_at, scanner.dateFrom, scanner.dateTo)
    ) {
      return eventNotAllowedResponse()
    }
  }
  // Med på varje loggrad, men bara för en telefon med egen nyckel.
  const scanDevice = scanner.kind === 'device' ? { scanner_device_id: scanner.deviceId } : {}

  if (ticketError) {
    return jsonResponse({ error: `Databasfel: ${ticketError.message}` }, 500)
  }

  // En annan arrangörs biljett behandlas som en okänd kod, hela vägen ner i
  // loggen: samma svar, inget ticket_id.
  const ticketOrganizerId = single<{ organizer_id?: string }>(
    ticketRow?.events as unknown as { organizer_id?: string } | { organizer_id?: string }[] | null,
  )?.organizer_id
  const ticket = scanner.kind === 'device' && ticketOrganizerId !== scanner.organizerId ? null : ticketRow

  // Okänd kod -> logga som "invalid" (utan ticket_id) och avvisa.
  if (!ticket) {
    await supabase.from('ticket_scans').insert({
      ticket_id: null,
      device,
      result: 'invalid',
      ...scanDevice,
    })
    return jsonResponse({
      result: 'invalid',
      holder_name: null,
      event_title: null,
      ticket_type: null,
      ticket_is_free: null,
      order_summary: null,
      checked_in_at: null,
      message: null,
      group_size: null,
      group_remaining: null,
      ...buildReasonFields({ reason: null, ticketEventId: null, ticketEventStartsAt: null }),
    })
  }

  // event (titel+status+starttid+archived_at) kan komma som objekt eller
  // array beroende på PostgREST-version, precis som ticket_types(name)
  // längre ner - samma single()-hjälpare.
  const event = single<{ title?: string; status?: string; starts_at?: string; archived_at?: string | null }>(
    ticket.events as unknown as
      | { title?: string; status?: string; starts_at?: string; archived_at?: string | null }
      | { title?: string; status?: string; starts_at?: string; archived_at?: string | null }[]
      | null,
  )
  const eventTitle = event?.title ?? null
  const order = single<{ archived_at?: string | null; status?: string | null }>(
    ticket.orders as unknown as
      | { archived_at?: string | null; status?: string | null }
      | { archived_at?: string | null; status?: string | null }[]
      | null,
  )

  const outcomeParams = {
    eventStatus: event?.status ?? null,
    ticketEventId: ticket.event_id,
    requestedEventId,
    ticketEventTitle: eventTitle,
    ticketEventStartsAt: event?.starts_at ?? null,
    orderArchivedAt: order?.archived_at ?? null,
    eventArchivedAt: event?.archived_at ?? null,
    orderStatus: order?.status ?? null,
    ...(scanner.kind === 'device'
      ? { checkinOpen: isCheckinOpen(event?.starts_at ?? null, scanner.isDemo, new Date()) }
      : {}),
  }
  let outcome = determineScanOutcome({ ...outcomeParams, ticketStatus: ticket.status as TicketStatus })

  // Biljettyp + köpsammansättning (ordern A2) - bara för svar där
  // biljetten hittades OCH inte avvisas för inställt event/fel
  // föreställning (showTicketType, se determineScanOutcome.ts). Den rena
  // beräkningen (ticket_type/ticket_is_free/order_summary) ligger i
  // buildTicketTypeInfo - index.ts hämtar bara raderna och normaliserar
  // PostgREST:s objekt-eller-array-form för den inbäddade relationen.
  let orderItemsForScan: OrderItemForScan[] = []
  if (outcome.showTicketType) {
    const { data: orderItems, error: orderItemsError } = await supabase
      .from('order_items')
      .select('ticket_type_id, qty, list_price_ore, ticket_types(name)')
      .eq('order_id', ticket.order_id)

    if (orderItemsError) {
      console.error('Kunde inte hämta order_items för scan-ticket', ticket.order_id, orderItemsError.message)
    } else if (orderItems) {
      orderItemsForScan = orderItems.map((item) => ({
        ticket_type_id: item.ticket_type_id,
        qty: item.qty,
        listPriceOre: item.list_price_ore,
        typeName: single<{ name: string }>(item.ticket_types as unknown as { name: string } | { name: string }[] | null)?.name ?? null,
      }))
    }
  }

  const { ticket_type: ticketType, ticket_is_free: ticketIsFree, order_summary: orderSummary } = buildTicketTypeInfo({
    showTicketType: outcome.showTicketType,
    ownTicketTypeId: ticket.ticket_type_id,
    orderItems: orderItemsForScan,
  })

  // checked_in_at i svaret: NU för en ny incheckning ("ok"), det
  // URSPRUNGLIGA incheckningstillfället för "duplicate" (oförändrat),
  // annars null (void, eller inställt event - oavsett biljettens egen
  // status).
  let checkedInAtResponse: string | null = null

  if (outcome.result === 'ok') {
    const checkedInAt = new Date().toISOString()
    // Villkoret status='valid' gör att bara EN av flera samtidiga skanningar
    // kan checka in biljetten: raden lästes ovan utan lås, så den kan ha
    // ändrats sedan dess.
    const { data: updatedRows, error: updateError } = await supabase
      .from('tickets')
      .update({ status: 'checked_in', checked_in_at: checkedInAt, checked_in_by: device })
      .eq('id', ticket.id)
      .eq('status', 'valid')
      .select('id')

    if (updateError) {
      return jsonResponse({ error: `Kunde inte checka in: ${updateError.message}` }, 500)
    }
    if (updatedRows.length > 0) {
      checkedInAtResponse = toIso8601Seconds(checkedInAt)
    } else {
      // Någon annan hann före. Läs om raden och svara utifrån den: normalt
      // "duplicate" med den andra skanningens tidpunkt, men "invalid" om
      // biljetten i stället hann makuleras.
      const { data: current, error: currentError } = await supabase
        .from('tickets')
        .select('status, checked_in_at')
        .eq('id', ticket.id)
        .maybeSingle()

      if (currentError || !current || current.status === 'valid') {
        return jsonResponse(
          { error: `Kunde inte checka in: ${currentError?.message ?? 'biljetten ändrades samtidigt, skanna igen.'}` },
          500,
        )
      }
      outcome = determineScanOutcome({ ...outcomeParams, ticketStatus: current.status as TicketStatus })
      if (outcome.result === 'duplicate') checkedInAtResponse = toIso8601Seconds(current.checked_in_at)
    }
  } else if (outcome.result === 'duplicate') {
    checkedInAtResponse = toIso8601Seconds(ticket.checked_in_at)
  }

  // Gruppräkningen och scan-loggen körs PARALLELLT (varje DB-anrop kostar
  // ~0,6 s, se core_event_stats-migrationen) - gruppfrågan läser tickets,
  // loggraden skriver ticket_scans, så de påverkar inte varandra. Statusarna
  // hämtas EFTER ev. incheckning ovan, så den skannade biljetten redan är
  // 'checked_in' i svaret på "hur många återstår".
  const wantsGroupInfo = outcome.result === 'ok' || outcome.result === 'duplicate'
  const [, groupRes, groupScanRes] = await Promise.all([
    supabase.from('ticket_scans').insert({
      ticket_id: ticket.id,
      device,
      result: scanLogResult(outcome),
      ...scanDevice,
    }),
    wantsGroupInfo
      ? supabase.from('tickets').select('status').eq('order_id', ticket.order_id).eq('event_id', ticket.event_id)
      : Promise.resolve(null),
    outcome.result === 'duplicate'
      ? supabase.from('ticket_scans').select('id').eq('ticket_id', ticket.id).eq('result', 'group_ok').limit(1)
      : Promise.resolve(null),
  ])

  let groupSize: number | null = null
  let groupRemaining: number | null = null
  if (groupRes) {
    if (groupRes.error) {
      console.error('Kunde inte hämta gruppen för scan-ticket', ticket.order_id, groupRes.error.message)
    } else {
      const counts = computeGroupCounts((groupRes.data ?? []).map((t) => t.status as string))
      groupSize = counts.group_size
      groupRemaining = counts.group_remaining
    }
  }

  // Redan incheckad via "Släpp in hela gruppen"? Då förklarar message det.
  let message = outcome.message
  if (outcome.result === 'duplicate' && groupScanRes && !groupScanRes.error && (groupScanRes.data ?? []).length > 0) {
    message = groupAdmitMessage(checkedInAtResponse)
  }

  // Namnet lämnas inte ut när biljettens föreställning ligger utanför
  // telefonens dagar. Titel och tid är kvar, så att personalen kan hjälpa
  // någon som kommit på fel dag.
  const showHolderName =
    scanner.kind !== 'device' || isEventInRange(event?.starts_at ?? null, scanner.dateFrom, scanner.dateTo)

  return jsonResponse({
    result: outcome.result,
    holder_name: showHolderName ? ticket.holder_name : null,
    event_title: eventTitle,
    ticket_type: ticketType,
    ticket_is_free: ticketIsFree,
    order_summary: orderSummary,
    checked_in_at: checkedInAtResponse,
    message,
    group_size: groupSize,
    group_remaining: groupRemaining,
    ...buildReasonFields({
      reason: outcome.reason,
      ticketEventId: ticket.event_id,
      ticketEventStartsAt: event?.starts_at ?? null,
    }),
  })
})
