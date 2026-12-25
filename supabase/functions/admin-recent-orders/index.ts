// admin-recent-orders
//
// Senaste ordrarna för arrangören, 25 per sida, för tabellen "Senaste
// ordrar" på /admin/dashboard. Bara LÄSNING - inga skrivningar, ingen
// schemaändring. Kräver Supabase Auth-JWT (verify_jwt = true), och
// organizer_id härleds alltid server-side via resolveOrganizer(req) -
// samma mönster som admin-event-tickets.
//
// GET /admin-recent-orders?page=1
//   page: 1-baserad, default 1. En sida hämtas bara när admin-UI:t
//   faktiskt ber om den (klick på sidbyte), aldrig i förväg.
//
// GET /admin-recent-orders?q=maria
//   Sökläge (2026-11-30): söker över ALLA arrangörens föreställningar på
//   köparens namn, e-post och order-ID (hela ID:t eller början av det,
//   bindestreck valfria). Ingen sidindelning - alla träffar returneras
//   (med ett tak på SEARCH_LIMIT som skydd mot en sökning på en enda
//   bokstav), så alla ordrar en köpare gjort syns på en gång. Sökläget tar
//   även med ARKIVERADE ordrar (med archived_at satt) - man söker för att
//   hitta en specifik order, och panelen visar att den är arkiverad.
//   Fortfarande bara ordrar med paid_at satt. Minst 2 tecken, annars
//   vanligt sidläge.
//
// Urval: ordrar med paid_at satt (dvs en biljett har faktiskt sålts -
// pending/utgångna checkouts syns inte), inte arkiverade, sorterade på
// paid_at nyast först. Status kan ändå vara 'cancelled' om ordern
// återbetalats i efterhand - den visas då med sin status.
//
// stripe_url byggs server-side: för payment_mode='connect' ligger
// betalningen på arrangörens eget Stripe-konto (konto-prefix i URL:en),
// för 'direct' på plattformskontot. Test/live avgörs av STRIPE_SECRET_KEY.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { presentBuyer } from '../_shared/buyerErased.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { stripeAccountForLinks, stripePaymentUrl } from '../_shared/stripeLinks.ts'

await instrumentEdgeFunctions()

const PAGE_SIZE = 25
const SEARCH_MIN_LENGTH = 2
const SEARCH_LIMIT = 500

// Bygger PostgREST-filtret för sökläget. Värdena citeras ("...") så att
// komma/parenteser i en sökterm inte kan bryta sig ur or()-uttrycket;
// citattecken, backslash och wildcard-tecken plockas bort helt.
//
// Order-ID: id är en uuid-kolumn, så ilike fungerar inte. En början av ett
// ID ("3f2a1b2c") blir i stället ett intervall [3f2a1b2c-0000-..., 3f2a1b2c-
// ffff-...] - Postgres jämför uuid bytevis, vilket ger samma ordning som
// hex-strängen. Kräver minst 6 hex-tecken så att vanliga ord ("ada") inte
// ger slumpträffar på ID.
function buildSearchFilter(raw: string): string | null {
  const term = raw.replace(/["\\*%]/g, '').trim()
  if (term.length < SEARCH_MIN_LENGTH) return null
  const clauses = [`buyer_name.ilike."*${term}*"`, `buyer_email.ilike."*${term}*"`]
  const hex = term.toLowerCase().replace(/-/g, '')
  if (/^[0-9a-f]{6,32}$/.test(hex)) {
    const toUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
    const lo = toUuid(hex.padEnd(32, '0'))
    const hi = toUuid(hex.padEnd(32, 'f'))
    clauses.push(`and(id.gte.${lo},id.lte.${hi})`)
  }
  return clauses.join(',')
}

interface OrderItemRow {
  qty: number
  unit_price_ore: number
  vat_rate: number
  ticket_types: { name: string } | null
}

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
  const pageParam = Number.parseInt(url.searchParams.get('page') ?? '1', 10)
  const page = Number.isFinite(pageParam) && pageParam >= 1 ? pageParam : 1
  const from = (page - 1) * PAGE_SIZE
  const to = from + PAGE_SIZE - 1
  const query = (url.searchParams.get('q') ?? '').trim()
  const searchFilter = query ? buildSearchFilter(query) : null

  const supabase = createAdminClient()

  const { data: organizer, error: organizerError } = await supabase
    .from('organizers')
    .select('id, payment_mode, stripe_account_id')
    .eq('id', auth.organizerId)
    .maybeSingle()

  if (organizerError || !organizer) {
    return jsonResponse({ error: 'Arrangören hittades inte.' }, 404)
  }

  // Arrangörs-scopingen (events!inner + events.organizer_id) gäller i
  // BÅDA lägena - sökningen kan aldrig nå en annan arrangörs ordrar.
  let ordersQuery = supabase
    .from('orders')
    .select(
      'id, buyer_name, buyer_email, buyer_erased_at, status, created_at, paid_at, total_ore, price_ore, qty, discount_amount_ore, stripe_payment_intent_id, confirmation_email_sent_at, archived_at, archived_reason, event_id, events!inner(id, title, starts_at, venue, organizer_id), order_items(qty, unit_price_ore, vat_rate, ticket_types(name))',
      { count: 'exact' },
    )
    .eq('events.organizer_id', auth.organizerId)
    .not('paid_at', 'is', null)

  if (searchFilter) {
    ordersQuery = ordersQuery.or(searchFilter).order('paid_at', { ascending: false }).limit(SEARCH_LIMIT)
  } else {
    ordersQuery = ordersQuery.is('archived_at', null).order('paid_at', { ascending: false }).range(from, to)
  }

  const { data: orders, error: ordersError, count } = await ordersQuery

  if (ordersError) {
    return jsonResponse({ error: `Kunde inte hämta ordrar: ${ordersError.message}` }, 500)
  }

  const linkAccount = stripeAccountForLinks(organizer)

  const formatted = (orders ?? []).map((o) => {
    const event = o.events as unknown as { id: string; title: string; starts_at: string | null; venue: string | null }
    const items = ((o.order_items as unknown as OrderItemRow[] | null) ?? []).map((i) => ({
      name: i.ticket_types?.name ?? null,
      qty: i.qty,
      unit_price_ore: i.unit_price_ore,
      vat_rate: i.vat_rate,
    }))
    const itemQty = items.reduce((sum, i) => sum + i.qty, 0)
    return {
      id: o.id,
      ...presentBuyer(o),
      status: o.status,
      created_at: toIso8601Seconds(o.created_at),
      paid_at: toIso8601Seconds(o.paid_at),
      // Samma fallback som admin-event-tickets: order_items är sanningen
      // efter kundvagnen, äldre ordrar faller tillbaka på kolumnerna
      // direkt på ordern.
      total_ore: o.total_ore ?? (o.price_ore !== null && o.qty !== null ? o.price_ore * o.qty : null),
      ticket_qty: itemQty > 0 ? itemQty : (o.qty ?? 0),
      discount_amount_ore: o.discount_amount_ore ?? 0,
      confirmation_email_sent_at: toIso8601Seconds(o.confirmation_email_sent_at),
      stripe_payment_intent_id: o.stripe_payment_intent_id,
      stripe_url: stripePaymentUrl(o.stripe_payment_intent_id, linkAccount),
      archived_at: toIso8601Seconds(o.archived_at),
      archived_reason: o.archived_reason,
      event: {
        id: event.id,
        title: event.title,
        starts_at: toIso8601Seconds(event.starts_at),
        venue: event.venue,
      },
      items,
    }
  })

  return jsonResponse({
    // Arrangörens id behövs av admin-UI:t för att lyssna på rätt
    // realtidskanal (se _shared/orderBroadcast.ts). Det är anroparens
    // EGEN arrangör - samma värde som admin-list-members redan returnerar.
    organizer_id: auth.organizerId,
    // query är satt (den tolkade söktermen) bara i sökläget - UI:t döljer
    // då sidbläddringen. truncated = fler träffar än SEARCH_LIMIT finns.
    query: searchFilter ? query : null,
    page: searchFilter ? 1 : page,
    page_size: searchFilter ? SEARCH_LIMIT : PAGE_SIZE,
    total: count ?? formatted.length,
    truncated: searchFilter ? (count ?? 0) > formatted.length : false,
    orders: formatted,
  })
})
