// order-status
//
// Publik, minimal-exponerande funktion som bekräftelsesidan (/kop/:slug/klar)
// pollar mot efter en Stripe Checkout-redirect. Returnerar ENDAST status
// (och vid "paid", antal biljetter) - aldrig köparens namn/e-post eller
// andra fält från orders-raden.
//
// Detta är det rekommenderade alternativet (se Tilläggsorder, avsnitt 4)
// till en bred `create policy ... on orders for select to anon using (true)`
// -policy, som skulle exponera HELA raden (inklusive buyer_email/buyer_name)
// till anon-nyckeln så fort frontend gör en bredare select någon annan
// gång. En liten service-role-funktion med ett smalt svarsformat håller
// samma säkerhetsnivå som resten av repot (admin-event-tickets,
// scan-ticket m.fl. gör samma sak: aldrig lita på RLS ensamt för att
// begränsa vad anon kan se).
//
// GET order-status?order_id=<uuid>
// -> { status: "pending" | "paid" | "expired" | "cancelled", ticket_count: number | null,
//      tickets: { ticket_code, qr_url, id, ticket_type, is_free, status: "valid" | "checked_in" }[] | null,
//      event: { title, venue, starts_at, slug, status, organizer_name,
//               poster_landscape_url, poster_portrait_url } | null,
//      related_orders: string[] }
//
// Order-id:t är en slumpad UUID och fungerar som nyckel till biljetterna,
// både här och under "Mina biljetter" i appen. Därför: aldrig namn, e-post
// eller betalningsuppgifter i svaret, och related_orders bara för ordrar
// med samma köparadress (se relatedOrderIds). Exempel i
// docs/order-status.example.json, skyddat av scripts/check-app-contract.mjs.
//
// "event" (ordern 2026-10-04: biljettkortet på bekräftelsesidan ska visa
// titel/datum/plats ovanför QR-koden, precis som mailet redan gör) - bara
// de tre fält som redan är publika via events SELECT-policyn, inget nytt
// läcker.
//
// `tickets` exponeras bara när status === 'paid', och innehåller aldrig
// personuppgifter från tickets-raden (t.ex. holder_name). Se Tilläggsordern "ScenPass-designmockupen" avsnitt 3.2:
// bekräftelsesidan ska visa den RIKTIGA QR-bilden (samma som redan
// skickas i mailet), inte ett fejkmönster. Bilderna ligger redan publikt
// i Storage-bucketen "qr" (laddas upp av stripe-webhook som
// <order_id>/<ticket.id>.png) - ingen ny lagring behövs, bara att bygga
// den publika URL:en här.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { trustedPosterUrl } from '../_shared/posterUrl.ts'

interface StatusTicket {
  ticket_code: string
  qr_url: string
  id: string
  ticket_type: string | null
  /** Biljettypens pris vid köpet, före rabattkod. null = okänt (köp före
   * oktober 2026), samma regel som ticket_is_free i scan-ticket. */
  is_free: boolean | null
  status: 'valid' | 'checked_in'
}

function single<T>(rel: T | T[] | null | undefined): T | null {
  return (Array.isArray(rel) ? rel[0] : rel) ?? null
}

const normalizeEmail = (value: string | null) => (value ?? '').trim().toLowerCase()

/** Ordrar som har brutits ut ur den här ordern OCH har samma köparadress.
 * En del som lämnats över till någon annan får aldrig synas: den har egna
 * biljettkoder. Går bara nedåt, aldrig till ursprungsordern eller syskon -
 * den som har länken till en utbruten del ska inte nå resten av köpet.
 *
 * split_from_order_id pekar alltid på roten. Delas en utbruten del i sin
 * tur finns kopplingen till just den delen bara i order_splits. */
async function relatedOrderIds(
  supabase: ReturnType<typeof createAdminClient>,
  order: { id: string; buyer_email: string | null; split_from_order_id: string | null },
): Promise<string[]> {
  const email = normalizeEmail(order.buyer_email)
  if (!email) return []

  let parts: { id: string; buyer_email: string | null }[]
  if (order.split_from_order_id === null) {
    const { data, error } = await supabase.from('orders').select('id, buyer_email').eq('split_from_order_id', order.id)
    if (error) throw new Error(error.message)
    parts = data ?? []
  } else {
    const { data, error } = await supabase
      .from('order_splits')
      .select('part:orders!order_splits_new_order_id_fkey(id, buyer_email)')
      .eq('order_id', order.id)
    if (error) throw new Error(error.message)
    parts = (data ?? []).flatMap((row) => single(row.part) ?? [])
  }
  return parts.filter((p) => normalizeEmail(p.buyer_email) === email).map((p) => p.id).sort()
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'GET') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  const url = new URL(req.url)
  const orderId = url.searchParams.get('order_id')
  if (!orderId) {
    return jsonResponse({ error: 'order_id krävs som query-param.' }, 400)
  }

  const supabase = createAdminClient()

  const { data: order, error } = await supabase
    .from('orders')
    .select(
      'id, status, buyer_email, split_from_order_id, events(title, venue, starts_at, slug, status, poster_landscape_url, poster_portrait_url, organizers(name))',
    )
    .eq('id', orderId)
    .maybeSingle()

  if (error) {
    return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
  }
  if (!order) {
    return jsonResponse({ error: 'Ordern hittades inte.' }, 404)
  }

  // Samma försvarsmönster som public-events/public-embed för en embeddad
  // to-one-relation - PostgREST/klienttyperna kan ge antingen ett objekt
  // eller en array beroende på sammanhang.
  const event = single(order.events)

  let tickets: StatusTicket[] | null = null
  let relatedOrders: string[] = []

  if (order.status === 'paid') {
    const [ticketsResult, itemsResult, related] = await Promise.all([
      supabase
        .from('tickets')
        .select('id, ticket_code, status, ticket_type_id, ticket_types(name)')
        .eq('order_id', order.id)
        // Makulerade biljetter (flyttad order) visas inte.
        .neq('status', 'void')
        .order('ticket_code', { ascending: true }),
      supabase.from('order_items').select('ticket_type_id, list_price_ore').eq('order_id', order.id),
      // Ett fel här får inte dölja biljetterna.
      relatedOrderIds(supabase, order).catch((err) => {
        console.error('order-status: kunde inte hämta utbrutna ordrar', err instanceof Error ? err.message : err)
        return []
      }),
    ])

    if (ticketsResult.error) {
      return jsonResponse({ error: `Kunde inte hämta biljetter: ${ticketsResult.error.message}` }, 500)
    }
    if (itemsResult.error) {
      console.error('order-status: kunde inte hämta orderrader', itemsResult.error.message)
    }
    relatedOrders = related

    const listPrice = new Map((itemsResult.data ?? []).map((item) => [item.ticket_type_id, item.list_price_ore]))
    tickets = (ticketsResult.data ?? []).map((t) => {
      const path = `${order.id}/${t.id}.png`
      const { data: publicUrlData } = supabase.storage.from('qr').getPublicUrl(path)
      const priceOre = listPrice.get(t.ticket_type_id) ?? null
      return {
        ticket_code: t.ticket_code,
        qr_url: publicUrlData.publicUrl,
        id: t.id,
        ticket_type: single(t.ticket_types)?.name ?? null,
        is_free: priceOre === null ? null : priceOre === 0,
        status: t.status,
      }
    })
  }

  // ticket_count räknas från de faktiska skapade tickets-raderna, inte
  // orders.qty (som lämnas null för nya kundvagns-ordrar - se
  // Tilläggsordern 2026-08-05, flera biljettyper i samma köp). Det är
  // dessutom mer robust än att summera order_items.qty, eftersom det
  // speglar vad som FAKTISKT skapades av stripe-webhook.
  return jsonResponse({
    status: order.status,
    ticket_count: order.status === 'paid' ? (tickets?.length ?? 0) : null,
    tickets,
    event: event
      ? {
          title: event.title,
          venue: event.venue,
          starts_at: toIso8601Seconds(event.starts_at),
          slug: event.slug,
          status: event.status,
          organizer_name: single(event.organizers)?.name ?? null,
          poster_landscape_url: trustedPosterUrl(event.poster_landscape_url),
          poster_portrait_url: trustedPosterUrl(event.poster_portrait_url),
        }
      : null,
    related_orders: relatedOrders,
  })
})
