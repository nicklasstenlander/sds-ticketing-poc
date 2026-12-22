// Ren beslutsfunktion för scan-ticket (ordern "Före försäljning"
// 2026-10-05, 1.2 - inställt event; ordern "Skannern ska veta vilken
// föreställning den släpper in till" 2026-10-06, A1 - fel föreställning;
// ordern "Skannern ska visa vilken typ av biljett som skannas"
// 2026-10-07, A2 - showTicketType).
// Egen fil, skild från index.ts, så den går att importera från
// scripts/check-scan-ticket.ts UTAN att samtidigt köra index.ts:s
// Deno.serve(...) som sidoeffekt av importen.
//
// DB-sidoeffekterna (uppdatera ticket-raden, logga ticket_scans, slå upp
// biljettyp/köpsammansättning) ligger kvar i index.ts, som fortfarande
// behöver riktig Supabase-åtkomst.
//
// Kontrollordning (ordern A1, bindande; arkiverat tillagt i ordern
// "Arkiv för ordrar och event" 2026-10-12, DEL 2 punkt 5 - FÖRST, före
// allt annat, samma result/status som "inställt event" (invalid) och
// inga nya svarsfält): 1) arkiverad order eller arkiverat event, 2)
// inställt event, 3) fel föreställning (bara om requestedEventId
// skickats OCH skiljer sig från biljettens eget event - en gammal
// appversion som aldrig skickar fältet ger requestedEventId=null och
// hoppar alltså över detta steg helt, exakt dagens beteende), 4)
// biljettens egen status - där "fel dag" (not_today, bara för en telefon
// med egen nyckel, 2026-12-22) går före ok/duplicate men efter avbokad och
// makulerad, för en sådan biljett gäller inte heller på rätt dag. Steg 3 körs INNAN steg 4 med flit - en redan
// incheckad biljett som skannas mot FEL event ska svara "fel
// föreställning", aldrig "duplicate" (det skulle avslöja att biljetten
// redan är använd, se ordertextens A1).
import { formatStockholmDateTimeSv } from '../_shared/salesState.ts'
import { notTodayMessage } from '../_shared/scannerRules.ts'
import { toIso8601Seconds } from '../_shared/time.ts'

export type ScanResultValue = 'ok' | 'duplicate' | 'invalid'

/** Maskinläsbar orsak till en avvisning (2026-12-22): fel föreställning
 * (appen kan erbjuda byte) och fel dag (bara för en telefon med egen
 * nyckel, aldrig för den delade token). Övriga avvisningar ger null. */
export type ScanReason = 'wrong_event' | 'not_today'

export interface ScanOutcome {
  result: ScanResultValue
  message: string | null
  /** ordern A2: false för EXAKT de två avvisningar som redan sätter
   * `message` (inställt event, fel föreställning) - index.ts ska då inte
   * fylla i ticket_type/ticket_is_free/order_summary alls, även om
   * biljetten i sig hittades i databasen. Ett eget, explicit fält
   * istället för att låta index.ts anta "message !== null => dölj typen"
   * - den kopplingen råkar stämma idag men är inte tänkt att vara en
   * implicit kontrakt mellan de två filerna. */
  showTicketType: boolean
  reason: ScanReason | null
}

export function determineScanOutcome(params: {
  ticketStatus: 'valid' | 'checked_in' | 'void'
  eventStatus: string | null
  /** Eventet biljetten faktiskt tillhör. */
  ticketEventId: string
  /** Eventet skanningen begärs för - null om fältet inte skickades alls
   * (gammal appversion, exakt dagens beteende). */
  requestedEventId: string | null
  ticketEventTitle: string | null
  ticketEventStartsAt: string | null
  /** orders.archived_at / events.archived_at (ordern 2026-10-12) - satt
   * (icke-null) om arkiverad. Antingen räcker för avvisning. */
  orderArchivedAt: string | null
  eventArchivedAt: string | null
  /** orders.status (ordern "Avbokning, återbetalning, omsändning och
   * köparmeddelanden" 2026-10-12, STEG 2 tillägg C) - EXTRA skydd,
   * inte den primära spärren. cancel_paid_order (admin-cancel-order,
   * och senare charge.refunded) sätter ALLTID biljetterna till 'void'
   * i SAMMA transaktion som ordern avbokas, så ticketStatus === 'void'
   * fångar redan det normala fallet. Det här är bara ett skyddsnät om
   * en biljett av någon anledning ändå skulle missa void-sättningen. */
  orderStatus: string | null
  /** false = föreställningen är inte i dag, se isCheckinOpen i
   * _shared/scannerRules.ts. Utelämnas för den delade token, som inte har
   * någon dagregel. */
  checkinOpen?: boolean
  now?: Date
}): ScanOutcome {
  if (params.orderArchivedAt || params.eventArchivedAt) {
    return { result: 'invalid', message: 'Ordern är arkiverad', showTicketType: false, reason: null }
  }

  if (params.eventStatus === 'cancelled') {
    return { result: 'invalid', message: 'Föreställningen är inställd', showTicketType: false, reason: null }
  }

  if (params.requestedEventId && params.requestedEventId !== params.ticketEventId) {
    const title = params.ticketEventTitle ?? 'en annan föreställning'
    const when = params.ticketEventStartsAt ? formatStockholmDateTimeSv(params.ticketEventStartsAt) : null
    return {
      result: 'invalid',
      message: when ? `Biljetten gäller ${title}, ${when}` : `Biljetten gäller ${title}`,
      showTicketType: false,
      reason: 'wrong_event',
    }
  }

  if (params.orderStatus === 'cancelled') {
    return { result: 'invalid', message: 'Ordern är avbokad', showTicketType: false, reason: null }
  }

  if (params.checkinOpen === false && params.ticketStatus !== 'void') {
    return {
      result: 'invalid',
      message: params.ticketEventStartsAt
        ? notTodayMessage(params.ticketEventStartsAt, params.now ?? new Date())
        : 'Föreställningen är inte i dag.',
      showTicketType: false,
      reason: 'not_today',
    }
  }

  if (params.ticketStatus === 'valid') return { result: 'ok', message: null, showTicketType: true, reason: null }
  if (params.ticketStatus === 'checked_in') return { result: 'duplicate', message: null, showTicketType: true, reason: null }
  return { result: 'invalid', message: null, showTicketType: true, reason: null } // status === 'void'
}

// === Orsak till avvisningen (2026-12-22) ===
//
// En telefon som står kvar på en tidigare föreställning nekar varje
// giltig biljett till nästa, och i appen ser det likadant ut som en
// okänd kod. Med de här fälten kan appen känna igen fallet och erbjuda
// byte av föreställning utan att tolka `message`.

export interface ScanReasonFields {
  reason: ScanReason | null
  ticket_event_id: string | null
  ticket_event_starts_at: string | null
}

/** Svarets tre orsaksfält. Biljettens eget event lämnas bara ut vid fel
 * föreställning. Funktionen får med flit inte biljettens status: svaret
 * ska vara detsamma oavsett om biljetten redan är incheckad på sin egen
 * föreställning. */
export function buildReasonFields(params: {
  reason: ScanReason | null
  ticketEventId: string | null
  ticketEventStartsAt: string | null
}): ScanReasonFields {
  if (params.reason !== 'wrong_event') {
    return { reason: params.reason, ticket_event_id: null, ticket_event_starts_at: null }
  }
  return {
    reason: 'wrong_event',
    ticket_event_id: params.ticketEventId,
    ticket_event_starts_at: toIso8601Seconds(params.ticketEventStartsAt),
  }
}

/** Värdet som loggas i ticket_scans.result. Loggen skiljer ut fel
 * föreställning från övriga avvisningar - svarets `result` gör det inte
 * (appen avkodar det som en strikt enum med tre värden). */
export function scanLogResult(outcome: ScanOutcome): ScanResultValue | ScanReason {
  return outcome.reason ?? outcome.result
}

// === Biljettyp + köpsammansättning (ordern A2) ===
//
// Egen ren funktion, skild från DB-anropen i index.ts, av samma skäl som
// determineScanOutcome ovan: ska gå att testa i scripts/check-scan-ticket.ts
// utan en riktig Supabase-anslutning. index.ts hämtar raderna från
// order_items (en rad per biljettyp i KUNDVAGNEN, inte en rad per
// biljett), normaliserar PostgREST:s objekt-eller-array-form för den
// inbäddade ticket_types(name)-relationen, och skickar in resultatet här.

export interface OrderItemForScan {
  ticket_type_id: string
  qty: number
  /** order_items.list_price_ore (migrationen 20261007000100) - radens
   * pris FÖRE eventuell rabattkod, INTE order_items.unit_price_ore (som
   * är det rabatterade/debiterade priset) och INTE typens nuvarande pris.
   * Rabattkoder tillämpas per rad (create-order, applyDiscountToLines) -
   * unit_price_ore för en vuxenbiljett med en 100%-kod blir 0, precis som
   * en genuint gratis barnbiljett, så unit_price_ore kan INTE användas
   * för "är gratis"-frågan (se filkommentaren till ticket_is_free nedan).
   * `null` för ett köp gjort INNAN migrationen 20261007000100 (kolumnen
   * är rent additiv, ingen backfill av befintliga rader) - ger
   * ticket_is_free=null ("okänt"), aldrig felaktigt false. */
  listPriceOre: number | null
  /** null bara om biljettypen sedan dess raderats (se admin-ticket-types
   * delete-flödet - blockeras dock av paid-ordrar, så detta bör i
   * praktiken aldrig inträffa för en rad som hör till en betald order). */
  typeName: string | null
}

export interface TicketTypeInfo {
  ticket_type: string | null
  ticket_is_free: boolean | null
  order_summary: { name: string; qty: number }[] | null
}

const ORDER_SUMMARY_MAX_ROWS = 6

/** Inga personuppgifter i returvärdet - bara biljettypens namn, pris-
 * flaggan, och kundvagnens rader (namn+antal). Inget här kommer från
 * tickets.holder_name eller orders.buyer_name/buyer_email. */
export function buildTicketTypeInfo(params: {
  /** determineScanOutcome().showTicketType - false (inställt event, fel
   * föreställning) ger {null, null, null} rakt av, utan att ens titta på
   * orderItems. */
  showTicketType: boolean
  /** tickets.ticket_type_id för DEN HÄR biljetten - null om biljetten
   * (bör inte förekomma längre, se migrationen 20261007000000) saknar typ. */
  ownTicketTypeId: string | null
  /** Samtliga order_items-rader för biljettens order_id - oberoende av
   * ownTicketTypeId, eftersom köpets sammansättning kan innehålla andra
   * typer än just den biljett som skannades. */
  orderItems: OrderItemForScan[]
}): TicketTypeInfo {
  if (!params.showTicketType) {
    return { ticket_type: null, ticket_is_free: null, order_summary: null }
  }

  const ownItem = params.ownTicketTypeId
    ? (params.orderItems.find((item) => item.ticket_type_id === params.ownTicketTypeId) ?? null)
    : null

  return {
    ticket_type: ownItem?.typeName ?? null,
    // "Saknas typen: null" (ordertexten) - ingen matchande order_items-rad
    // hittad (eller ingen ticket_type_id alls på biljetten) ger null, inte
    // false. Avgörs av listPriceOre (priset FÖRE rabattkod), inte
    // unit_price_ore - se filkommentaren på OrderItemForScan.listPriceOre.
    // listPriceOre===null (köp gjort före migrationen 20261007000100, ingen
    // backfill) ger OCKSÅ null ("okänt") - `null === 0` vore `false` i
    // JS och skulle felaktigt visa en gammal biljett som "inte gratis".
    ticket_is_free: ownItem && ownItem.listPriceOre !== null ? ownItem.listPriceOre === 0 : null,
    order_summary:
      params.orderItems.length > 0
        ? params.orderItems
            .map((item) => ({ name: item.typeName ?? 'Okänd biljettyp', qty: item.qty }))
            .slice(0, ORDER_SUMMARY_MAX_ROWS)
        : null,
  }
}

// === Gruppincheckning ("Släpp in hela gruppen", 2026-12-07) ===
//
// Rena hjälpfunktioner, skilda från DB-anropen i index.ts (samma motiv som
// ovan: testbara utan Supabase, se scripts/check-admit-group.test.mjs).

/** group_size = ordens biljetter på samma event som inte är 'void';
 * group_remaining = hur många av dem som fortfarande är 'valid'
 * (inte incheckade). Anroparen ska ha hämtat statusarna EFTER att den
 * skannade biljetten eventuellt checkats in. */
export function computeGroupCounts(statuses: string[]): { group_size: number; group_remaining: number } {
  return {
    group_size: statuses.filter((s) => s !== 'void').length,
    group_remaining: statuses.filter((s) => s === 'valid').length,
  }
}

/** "Insläppt med gruppen kl 14:22" - klockslaget i Europe/Stockholm
 * oavsett serverns tidszon (Deno Deploy kör UTC). */
export function groupAdmitMessage(checkedInAtIso: string | null): string {
  if (!checkedInAtIso) return 'Insläppt med gruppen'
  const time = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(checkedInAtIso))
  return `Insläppt med gruppen kl ${time}`
}
