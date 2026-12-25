// admin-event-tickets
//
// Returnerar ett event, dess biljettyper, dess ordrar och dess biljetter
// (status, incheckningstid m.m.) för admin-detaljvyn. Kräver giltig
// Supabase Auth-JWT (se _shared/organizerAuth.ts), och eventet måste
// tillhöra den inloggade användarens egen arrangör (Tilläggsordern
// 2026-08-05) - samma 404-för-annan-arrangörs-event-mönster som
// admin-update-event.
// event_id skickas som query-param: /admin-event-tickets?event_id=<uuid>
//
// orders (ordern "Arkiv för ordrar och event" 2026-10-12) - en rad per
// order för eventet, med total_ore beräknat från order_items (orders.
// total_ore är null för äldre köp före kundvagnen, se filkommentaren i
// 20260106000100_order_items_cart.sql) så UI:t alltid kan visa ett
// belopp. Det här är FÖRSTA stället i admin-UI:t som visar köparens namn/
// e-post på en lista - tidigare bara exponerat via tickets.holder_name
// (gästlistan), som kan skilja sig från beställaren.
//
// Orderpanelen (2026-11-30): varje order har också samma detaljfält som
// admin-recent-orders (paid_at, confirmation_email_sent_at,
// discount_amount_ore, stripe_payment_intent_id, stripe_url, items) så att
// Ordrar-fliken kan öppna samma OrderDetailPanel som Dashboard. stripe_url
// byggs med _shared/stripeLinks.ts - samma helper som admin-recent-orders.
//
// split_from_order_id (2026-12, admin-split-order): satt på en order som
// brutits ut ur en annan - admin visar den som "Delad". Kräver migrationen
// 20261221220158_split_paid_order.sql.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { presentBuyer } from '../_shared/buyerErased.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { stripeAccountForLinks, stripePaymentUrl } from '../_shared/stripeLinks.ts'

interface OrderItemRow {
  qty: number
  unit_price_ore: number
  vat_rate: number
  ticket_types: { name: string } | null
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
  const eventId = url.searchParams.get('event_id')
  if (!eventId) {
    return jsonResponse({ error: 'event_id krävs som query-param.' }, 400)
  }

  const supabase = createAdminClient()

  const { data: event, error: eventError } = await supabase
    .from('events')
    .select(
      'id, slug, title, venue, starts_at, status, created_at, capacity, sold_count, poster_landscape_url, poster_portrait_url, organizer_id, sales_open_at, archived_at, archived_by, archived_reason',
    )
    .eq('id', eventId)
    .maybeSingle()

  if (eventError) {
    return jsonResponse({ error: `Kunde inte hämta event: ${eventError.message}` }, 500)
  }
  if (!event || event.organizer_id !== auth.organizerId) {
    return jsonResponse({ error: 'Eventet hittades inte.' }, 404)
  }

  const { data: ticketTypes, error: ticketTypesError } = await supabase
    .from('ticket_types')
    .select('id, event_id, name, price_ore, vat_rate, sold_count, sort_order, created_at')
    .eq('event_id', eventId)
    .order('sort_order', { ascending: true })

  if (ticketTypesError) {
    return jsonResponse({ error: `Kunde inte hämta biljettyper: ${ticketTypesError.message}` }, 500)
  }

  const { data: tickets, error: ticketsError } = await supabase
    .from('tickets')
    .select('id, order_id, ticket_type_id, ticket_code, holder_name, status, checked_in_at, checked_in_by, orders!inner(demo_kind)')
    .eq('event_id', eventId)
    // Demobiljetterna till Apples granskare är ingen försäljning: de syns
    // bara i admin-demo-tickets.
    .is('orders.demo_kind', null)
    .order('checked_in_at', { ascending: true, nullsFirst: false })

  if (ticketsError) {
    return jsonResponse({ error: `Kunde inte hämta biljetter: ${ticketsError.message}` }, 500)
  }

  const { data: orders, error: ordersError } = await supabase
    .from('orders')
    .select(
      'id, buyer_name, buyer_email, buyer_erased_at, status, created_at, paid_at, total_ore, price_ore, qty, discount_amount_ore, stripe_payment_intent_id, confirmation_email_sent_at, archived_at, archived_by, archived_reason, terms_version, split_from_order_id, order_items(qty, unit_price_ore, vat_rate, ticket_types(name))',
    )
    .eq('event_id', eventId)
    .is('demo_kind', null)
    .order('created_at', { ascending: false })

  if (ordersError) {
    return jsonResponse({ error: `Kunde inte hämta ordrar: ${ordersError.message}` }, 500)
  }

  // Betalningslänkarna pekar på arrangörens Stripe-konto (connect) eller
  // plattformskontot (direct) - samma regel som admin-recent-orders.
  const { data: organizer, error: organizerError } = await supabase
    .from('organizers')
    .select('payment_mode, stripe_account_id')
    .eq('id', auth.organizerId)
    .maybeSingle()

  if (organizerError || !organizer) {
    return jsonResponse({ error: 'Arrangören hittades inte.' }, 404)
  }
  const linkAccount = stripeAccountForLinks(organizer)

  const { organizer_id: _organizerId, ...eventWithoutOrganizerId } = event
  const formattedEvent = {
    ...eventWithoutOrganizerId,
    starts_at: toIso8601Seconds(event.starts_at),
    created_at: toIso8601Seconds(event.created_at),
  }
  const formattedTicketTypes = (ticketTypes ?? []).map((t) => ({
    ...t,
    created_at: toIso8601Seconds(t.created_at),
  }))
  const formattedTickets = (tickets ?? []).map(({ orders: _orders, ...t }) => ({
    ...t,
    checked_in_at: toIso8601Seconds(t.checked_in_at),
  }))
  // total_ore/ticket_qty: order_items är sanningen för köp gjorda EFTER
  // kundvagnen (20260106000100) - de äldre, backfillade raderna faller
  // tillbaka på orders.total_ore/price_ore*qty direkt på ordern (samma
  // fallback-mönster som export-sales/EventsPage.tsx använder på andra
  // håll i kodbasen).
  const formattedOrders = (orders ?? []).map((o) => {
    const { order_items, price_ore, qty, buyer_erased_at: _buyerErasedAt, ...rest } = o
    const items = ((order_items as unknown as OrderItemRow[] | null) ?? []).map((i) => ({
      name: i.ticket_types?.name ?? null,
      qty: i.qty,
      unit_price_ore: i.unit_price_ore,
      vat_rate: i.vat_rate,
    }))
    const itemQty = items.reduce((sum, i) => sum + i.qty, 0)
    return {
      ...rest,
      ...presentBuyer(o),
      created_at: toIso8601Seconds(o.created_at),
      paid_at: toIso8601Seconds(o.paid_at),
      archived_at: toIso8601Seconds(o.archived_at),
      confirmation_email_sent_at: toIso8601Seconds(o.confirmation_email_sent_at),
      discount_amount_ore: o.discount_amount_ore ?? 0,
      total_ore: o.total_ore ?? (price_ore !== null && qty !== null ? price_ore * qty : null),
      ticket_qty: itemQty > 0 ? itemQty : (qty ?? 0),
      stripe_url: stripePaymentUrl(o.stripe_payment_intent_id, linkAccount),
      items,
    }
  })

  return jsonResponse({
    event: formattedEvent,
    ticket_types: formattedTicketTypes,
    tickets: formattedTickets,
    orders: formattedOrders,
  })
})
