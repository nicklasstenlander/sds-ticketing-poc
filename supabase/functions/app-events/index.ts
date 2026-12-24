// app-events
//
// Evenemangen för Rideau-appen, från alla arrangörer. Publik, bara
// läsning. Egen funktion eftersom public-embed kräver en arrangör och har
// max 12 event, och är CORE-appens kontrakt.
//
// GET app-events
// -> { events: AppEvent[], server_time }
//    Kommande, publicerade, ej arkiverade event från aktiva arrangörer,
//    sorterade på tid, högst 200. Demoarrangörer finns aldrig i listan.
//
// GET app-events?slug=<slug>
// -> { event: AppEvent + detaljfält, server_time }
//    Även demoevent (App Review) och event som redan har börjat
//    (sales_state "ended"). 404 EVENT_NOT_FOUND annars.
//
// Exponerar aldrig capacity, sold_count eller interna fält: servern räknar
// ut sales_state och low_stock. Exempel i docs/app-events.example.json,
// skyddat av scripts/check-app-contract.mjs.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { corsHeaders, handleOptions } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { computeSalesState, type SalesState } from '../_shared/salesState.ts'
import { computePricingSummary } from '../_shared/ticketPricing.ts'
import { trustedPosterUrl } from '../_shared/posterUrl.ts'
import { categoryLabel } from '../_shared/eventCategories.ts'
import { isLowStock } from '../_shared/lowStock.ts'
import { MAX_TOTAL_QTY } from '../_shared/purchaseLimits.ts'
import { readPlatformFeeFlatOre, readPlatformFeeMode } from '../_shared/platformFee.ts'

const MAX_EVENTS = 200

// Biljettyperna bäddas in i samma fråga: ett separat .in() med 200 id:n
// skulle ge en mycket lång adress.
const LIST_COLUMNS =
  'slug, title, venue, starts_at, sales_open_at, capacity, sold_count, poster_landscape_url, poster_portrait_url, category, city, family_friendly, ticket_types(id, name, price_ore, sort_order), organizers!inner(name, slug, payment_mode)'
const DETAIL_COLUMNS = LIST_COLUMNS.replace('payment_mode)', 'payment_mode, legal_name, org_number, terms_url), description')

interface OrganizerRow {
  name: string
  slug: string
  payment_mode: string
  legal_name?: string | null
  org_number?: string | null
  terms_url?: string | null
}

interface EventRow {
  slug: string
  title: string
  venue: string | null
  starts_at: string | null
  sales_open_at: string | null
  capacity: number
  sold_count: number
  poster_landscape_url: string | null
  poster_portrait_url: string | null
  category: string | null
  city: string | null
  family_friendly: boolean
  description?: string | null
  ticket_types: { id: string; name: string; price_ore: number; sort_order: number }[]
  organizers: OrganizerRow | OrganizerRow[]
}

interface AppEvent {
  slug: string
  title: string
  organizer_name: string
  organizer_slug: string
  venue: string | null
  starts_at: string | null
  from_price_ore: number | null
  to_price_ore: number | null
  free_ticket_names: string[]
  poster_landscape_url: string | null
  poster_portrait_url: string | null
  sales_open_at: string | null
  sales_state: SalesState
  low_stock: boolean
  web_url: string
  category: string | null
  category_label: string | null
  city: string | null
  family_friendly: boolean
}

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

function databaseError(message: string): Response {
  console.error('app-events: databasfel', message)
  return respond({ error: 'Kunde inte hämta evenemangen.', code: 'SERVER_ERROR' }, 500)
}

const organizerOf = (ev: EventRow) => (Array.isArray(ev.organizers) ? ev.organizers[0] : ev.organizers)

function toAppEvent(ev: EventRow, frontendBaseUrl: string, now: Date): AppEvent {
  const organizer = organizerOf(ev)
  const pricing = computePricingSummary(ev.ticket_types)
  const label = categoryLabel(ev.category)
  const salesState = computeSalesState({
    salesOpenAt: ev.sales_open_at,
    startsAt: ev.starts_at,
    soldCount: ev.sold_count,
    capacity: ev.capacity,
    now,
  })
  return {
    slug: ev.slug,
    title: ev.title,
    organizer_name: organizer.name,
    organizer_slug: organizer.slug,
    venue: ev.venue,
    starts_at: toIso8601Seconds(ev.starts_at),
    from_price_ore: pricing.from_price_ore,
    to_price_ore: pricing.to_price_ore,
    free_ticket_names: pricing.free_ticket_names,
    poster_landscape_url: trustedPosterUrl(ev.poster_landscape_url),
    poster_portrait_url: trustedPosterUrl(ev.poster_portrait_url),
    sales_open_at: toIso8601Seconds(ev.sales_open_at),
    sales_state: salesState,
    // Som på /evenemang: "få kvar" visas bara medan biljetterna säljs.
    low_stock: salesState === 'open' && ev.ticket_types.length > 0 && isLowStock(ev.capacity, ev.sold_count),
    web_url: `${frontendBaseUrl}/#/kop/${ev.slug}`,
    // En kod som den här versionen inte känner till visas som ingen kategori.
    category: label ? ev.category : null,
    category_label: label,
    city: ev.city,
    family_friendly: ev.family_friendly,
  }
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'GET') return respond({ error: 'Metoden stöds inte.' }, 405)

  const frontendBaseUrl = (Deno.env.get('FRONTEND_BASE_URL') ?? '').replace(/\/+$/, '')
  if (!frontendBaseUrl) {
    return respond({ error: 'FRONTEND_BASE_URL är inte konfigurerad på servern.', code: 'SERVER_ERROR' }, 500)
  }

  const supabase = createAdminClient()
  const now = new Date()
  const serverTime = toIso8601Seconds(now)
  const slug = new URL(req.url).searchParams.get('slug')

  if (slug !== null) {
    const { data, error } = await supabase
      .from('events')
      .select(DETAIL_COLUMNS)
      .eq('slug', slug.trim())
      .eq('status', 'published')
      .is('archived_at', null)
      .eq('organizers.active', true)
      .order('sort_order', { referencedTable: 'ticket_types', ascending: true })
      .maybeSingle()
    if (error) return databaseError(error.message)
    if (!data) return respond({ error: 'Eventet hittades inte.', code: 'EVENT_NOT_FOUND' }, 404)

    const ev = data as unknown as EventRow
    const organizer = organizerOf(ev)
    // Samma regel som create-order: 'direct' tar aldrig ut någon avgift.
    const chargesFlatFee = organizer.payment_mode !== 'direct' && readPlatformFeeMode() === 'flat_per_ticket'
    return respond({
      event: {
        ...toAppEvent(ev, frontendBaseUrl, now),
        description: ev.description ?? null,
        ticket_types: ev.ticket_types.map((t) => ({ id: t.id, name: t.name, price_ore: t.price_ore })),
        max_tickets: MAX_TOTAL_QTY,
        service_fee_ore: chargesFlatFee ? readPlatformFeeFlatOre() : 0,
        terms_url: organizer.terms_url ?? null,
        legal_name: organizer.legal_name ?? null,
        org_number: organizer.org_number ?? null,
      },
      server_time: serverTime,
    })
  }

  const { data, error } = await supabase
    .from('events')
    .select(LIST_COLUMNS)
    .eq('status', 'published')
    .is('archived_at', null)
    .gt('starts_at', now.toISOString())
    .eq('organizers.active', true)
    .eq('organizers.is_demo', false)
    .order('starts_at', { ascending: true })
    .order('slug', { ascending: true })
    .order('sort_order', { referencedTable: 'ticket_types', ascending: true })
    .limit(MAX_EVENTS)
  if (error) return databaseError(error.message)

  return respond({
    events: (data as unknown as EventRow[]).map((ev) => toAppEvent(ev, frontendBaseUrl, now)),
    server_time: serverTime,
  })
})
