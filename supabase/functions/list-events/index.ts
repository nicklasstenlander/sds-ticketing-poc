// list-events
//
// Anropas av den framtida iOS-scanner-appen. Returnerar publicerade events
// (id, titel, datum, antal sålda biljetter) så appen kan visa en lista att
// välja event att scanna mot. Samma behörighet som scan-ticket, se
// _shared/scannerAuth.ts. Med telefonens egen nyckel (2026-12-22) listas
// bara arrangörens event inom nyckelns datum, varje event får
// checkin_open, och svaret får access { organizer_name, date_from, date_to }.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { resolveScanner } from '../_shared/scannerAuth.ts'
import { isCheckinOpen, nextDate, startOfStockholmDay } from '../_shared/scannerRules.ts'

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'GET' && req.method !== 'POST') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  const auth = await resolveScanner(req)
  if (!auth.ok) return auth.response
  const scanner = auth.scanner

  const supabase = createAdminClient()
  // capacity/sold_count ligger direkt på events (delad kapacitetspool,
  // se rättelseordern 2026-08-05) - ingen aggregering över ticket_types
  // behövs längre här.
  let query = supabase
    .from('events')
    .select('id, title, venue, starts_at, capacity, sold_count, poster_landscape_url, poster_portrait_url, organizers(name)')
    .eq('status', 'published')
    // Arkiverade event (ordern "Arkiv för ordrar och event" 2026-10-12)
    // ska inte visas i scannerappens eventlista - samma motivering som
    // public-events.
    .is('archived_at', null)
    .order('starts_at', { ascending: true })
  if (scanner.kind === 'device') {
    query = query.eq('organizer_id', scanner.organizerId).gte('starts_at', startOfStockholmDay(scanner.dateFrom))
    if (scanner.dateTo) query = query.lt('starts_at', startOfStockholmDay(nextDate(scanner.dateTo)))
  }
  const { data, error } = await query

  if (error) {
    return jsonResponse({ error: `Kunde inte hämta events: ${error.message}` }, 500)
  }

  const publishedEvents = data ?? []

  // checked_in_count är obligatoriskt i svaret: med två entréer igång kan
  // appen inte räkna incheckningar lokalt (varje enhet ser bara sina egna
  // scanningar), så servern måste räkna det. Ett samlat anrop mot tickets
  // (istället för en fråga per event) håller detta till en enda extra
  // databasrundtur oavsett hur många publicerade events det finns.
  const eventIds = publishedEvents.map((e) => e.id)
  const checkedInCounts = new Map<string, number>()

  if (eventIds.length > 0) {
    const { data: checkedInTickets, error: countError } = await supabase
      .from('tickets')
      .select('event_id')
      .eq('status', 'checked_in')
      .in('event_id', eventIds)

    if (countError) {
      return jsonResponse(
        { error: `Kunde inte räkna incheckningar: ${countError.message}` },
        500,
      )
    }

    for (const row of checkedInTickets ?? []) {
      checkedInCounts.set(row.event_id, (checkedInCounts.get(row.event_id) ?? 0) + 1)
    }
  }

  const now = new Date()
  const events = publishedEvents.map((e) => {
    const organizer = Array.isArray(e.organizers) ? e.organizers[0] : e.organizers
    return {
      id: e.id,
      title: e.title,
      venue: e.venue,
      date: toIso8601Seconds(e.starts_at),
      capacity: e.capacity,
      sold_count: e.sold_count,
      checked_in_count: checkedInCounts.get(e.id) ?? 0,
      poster_landscape_url: e.poster_landscape_url,
      poster_portrait_url: e.poster_portrait_url,
      organizer_name: organizer?.name ?? null,
      ...(scanner.kind === 'device' ? { checkin_open: isCheckinOpen(e.starts_at, scanner.isDemo, now) } : {}),
    }
  })

  if (scanner.kind === 'device') {
    return jsonResponse({
      events,
      access: { organizer_name: scanner.organizerName, date_from: scanner.dateFrom, date_to: scanner.dateTo },
    })
  }
  return jsonResponse({ events })
})
