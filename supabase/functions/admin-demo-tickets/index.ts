// admin-demo-tickets
//
// Fem demobiljetter för Apples granskare (Rideau 2.0, fas 4): en grupp på
// tre, en enkel och en som redan är incheckad. Se migrationen
// 20261225160000_demo_tickets.sql för hur de hålls borta från försäljning,
// export, statistik och mejl.
//
// GET                          -> { events: [{ id, title, starts_at, tickets: { total, checked_in } }] }
// GET  ?event_id=...&format=pdf -> PDF med QR-koderna, en sida per biljett
// POST { event_id }            -> { result: 'created' | 'reset' }
//        Skapar biljetterna första gången, återställer dem sedan till
//        utgångsläget. Koderna är desamma efter en återställning, så PDF:en
//        som redan lämnats till Apple fortsätter att gälla.
//
// Bara plattformsadmin med en demoarrangör vald (403), och bara den
// arrangörens event (404). Databasen kontrollerar is_demo en gång till.
// Biljettkoderna lämnas bara ut i PDF:en och loggas aldrig.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { corsHeaders, handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { denyUnlessDemoAdmin } from '../_shared/demoAccess.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { generateTicketCode } from '../_shared/base32.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { buildTicketsPdf } from '../_shared/ticketPdf.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const REFUSALS: Record<string, string> = {
  not_demo_event: 'Eventet hör inte till en demoarrangör.',
  not_published: 'Demoeventet måste vara publicerat innan biljetterna kan skapas.',
  needs_two_types: 'Demoeventet måste ha minst två biljettyper.',
}

// Granskaren läser engelska.
const KINDS = [
  { kind: 'group', label: 'group ticket' },
  { kind: 'single', label: 'single ticket' },
  { kind: 'checked_in', label: 'already used' },
] as const

interface DemoTicket {
  event_id: string
  ticket_code: string
  status: string
  ticket_types: { name: string; sort_order: number }
  orders: { demo_kind: string }
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  const auth = await resolveOrganizer(req)
  if (!auth) return jsonResponse({ error: 'Ej behörig. Logga in i admin igen.' }, 401)
  const supabase = createAdminClient()
  const denied = await denyUnlessDemoAdmin(supabase, auth)
  if (denied) return denied

  if (req.method === 'GET') {
    const params = new URL(req.url).searchParams
    if (params.get('format') === 'pdf') return await pdf(params.get('event_id'))

    const { data: events, error } = await supabase
      .from('events')
      .select('id, title, starts_at')
      .eq('organizer_id', auth.organizerId)
      .eq('status', 'published')
      .is('archived_at', null)
      .order('starts_at', { ascending: true })
    if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
    const { tickets, error: ticketsError } = await demoTickets((events ?? []).map((e) => e.id))
    if (ticketsError) return jsonResponse({ error: `Databasfel: ${ticketsError.message}` }, 500)
    return jsonResponse({
      events: (events ?? []).map((e) => {
        const own = tickets.filter((t) => t.event_id === e.id)
        return {
          id: e.id,
          title: e.title,
          starts_at: toIso8601Seconds(e.starts_at),
          tickets: { total: own.length, checked_in: own.filter((t) => t.status === 'checked_in').length },
        }
      }),
    })
  }

  if (req.method !== 'POST') return jsonResponse({ error: 'Metoden stöds inte.' }, 405)

  let body: { event_id?: unknown } | null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }
  const { event, response } = await ownEvent(body?.event_id)
  if (!event) return response

  const { data: result, error } = await supabase.rpc('prepare_demo_tickets', {
    p_event_id: event.id,
    p_ticket_codes: Array.from({ length: 5 }, generateTicketCode),
  })
  if (error) return jsonResponse({ error: `Kunde inte förbereda demobiljetterna: ${error.message}` }, 500)
  if (REFUSALS[result]) return jsonResponse({ error: REFUSALS[result], code: result.toUpperCase() }, 409)
  return jsonResponse({ result })

  async function ownEvent(id: unknown) {
    const notFound = { event: null, response: jsonResponse({ error: 'Eventet hittades inte.' }, 404) }
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return notFound
    const { data, error } = await supabase
      .from('events')
      .select('id, title, venue, starts_at')
      .eq('id', id)
      .eq('organizer_id', auth!.organizerId)
      .maybeSingle()
    if (error) return { event: null, response: jsonResponse({ error: `Databasfel: ${error.message}` }, 500) }
    return data ? { event: data, response: null as never } : notFound
  }

  async function demoTickets(eventIds: string[]) {
    const { data, error } = await supabase
      .from('tickets')
      .select('event_id, ticket_code, status, ticket_types(name, sort_order), orders!inner(demo_kind)')
      .in('event_id', eventIds)
      .not('orders.demo_kind', 'is', null)
      .order('ticket_code')
    return { tickets: (data ?? []) as unknown as DemoTicket[], error }
  }

  async function pdf(eventId: string | null): Promise<Response> {
    const { event, response } = await ownEvent(eventId)
    if (!event) return response
    const { tickets, error } = await demoTickets([event.id])
    if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
    if (tickets.length === 0) return jsonResponse({ error: 'Skapa demobiljetterna först.', code: 'NO_DEMO_TICKETS' }, 409)

    const pages = KINDS.flatMap(({ kind, label }) => {
      const own = tickets
        .filter((t) => t.orders.demo_kind === kind)
        .sort((a, b) => a.ticket_types.sort_order - b.ticket_types.sort_order)
      return own.map((t, i) => ({
        code: t.ticket_code,
        typeName: `${t.ticket_types.name} (${label}${own.length > 1 ? ` ${i + 1} of ${own.length}` : ''})`,
      }))
    })
    const bytes = await buildTicketsPdf({
      eventTitle: event.title,
      startsAt: event.starts_at,
      venue: event.venue,
      buyerName: 'Demo – for App Review only',
      orderId: '',
      tickets: pages,
    })
    return new Response(bytes, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="rideau-demo-tickets.pdf"',
        'Cache-Control': 'no-store',
      },
    })
  }
})
