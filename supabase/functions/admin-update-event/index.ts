// admin-update-event
//
// Redigerar ett befintligt event. PATCH-liknande semantik: bara fält som
// faktiskt skickas i body uppdateras, resten lämnas orörda. Kräver giltig
// Supabase Auth-JWT (se _shared/organizerAuth.ts), och - avgörande för
// dataisoleringen (Tilläggsordern 2026-08-05) - eventet måste TILLHÖRA
// den inloggade användarens egen arrangör. Ett event_id som pekar på en
// annan arrangörs event ger 404, INTE 403 - avslöjar inte ens att raden
// existerar.
//
// Pris/moms hanteras INTE längre här - se admin-ticket-types. capacity
// hanteras dock HÄR (rättelseordern 2026-08-05, delad kapacitetspool) -
// eventet har en delad pott platser som alla biljettyper tar från, ingen
// egen kapacitet per typ längre. Kapacitetskontroll mot sold_count sker
// alltså här, precis som innan biljettyper fanns.
//
// Publiceringsspärr (Tilläggsordern avsnitt 5): ett event kan bara sättas
// till status "published" om det har minst en biljettyp, och från utkast
// bara om kategori och ort är ifyllda (Rideau 2.0, fas 3B). Detta kontrolleras
// här, inte bara i frontend, eftersom backend-spärren är den som faktiskt
// gäller.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { parseAdminDateTimeInput } from '../_shared/stockholmTime.ts'
import { canonicalCity, fetchKnownCities, parseEventDetails } from '../_shared/eventDetails.ts'

interface UpdateEventBody {
  event_id?: string
  title?: string
  venue?: string
  description?: string
  starts_at?: string
  capacity?: number
  status?: 'draft' | 'published'
  // Schemalagt biljettsläpp (ordern 2026-10-03) - ISO-sträng, eller null
  // för att rensa (släpp direkt). undefined = fältet rörs inte alls.
  sales_open_at?: string | null
  // Väntelista när speltiden är slutsåld (2026-11). undefined = rörs inte.
  waitlist_enabled?: boolean
  // Rideau 2.0, fas 3B. undefined = rörs inte, null eller '' = töms.
  category?: string | null
  city?: string | null
  family_friendly?: boolean
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  const auth = await resolveOrganizer(req)
  if (!auth) {
    return jsonResponse({ error: 'Ej behörig. Logga in i admin igen.' }, 401)
  }

  let body: UpdateEventBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }

  const eventId = (body.event_id ?? '').trim()
  if (!eventId) {
    return jsonResponse({ error: 'event_id krävs.' }, 400)
  }

  const supabase = createAdminClient()

  const { data: current, error: currentError } = await supabase
    .from('events')
    .select('id, status, sold_count, organizer_id, starts_at, sales_open_at, category, city')
    .eq('id', eventId)
    .maybeSingle()

  if (currentError) {
    return jsonResponse({ error: `Databasfel: ${currentError.message}` }, 500)
  }
  // Ingen träff ELLER en annan arrangörs event - samma 404 i båda fallen,
  // avslöjar inte att raden existerar hos någon annan.
  if (!current || current.organizer_id !== auth.organizerId) {
    return jsonResponse({ error: 'Eventet hittades inte.' }, 404)
  }
  if (current.status === 'cancelled') {
    return jsonResponse(
      { error: 'Eventet är inställt och kan inte redigeras. Detta stöds inte i denna PoC.' },
      409,
    )
  }

  const update: Record<string, unknown> = {}

  if (body.title !== undefined) {
    const title = body.title.trim()
    if (!title) return jsonResponse({ error: 'Titel kan inte vara tom.' }, 400)
    update.title = title
  }

  if (body.venue !== undefined) {
    update.venue = body.venue.trim() || null
  }

  if (body.description !== undefined) {
    update.description = body.description.trim() || null
  }

  if (body.starts_at !== undefined) {
    // steg 1b (2026-10-03): en sträng UTAN tidszon tolkas som Europe/
    // Stockholm, inte serverns egen körtidszon (UTC) - se
    // _shared/stockholmTime.ts. Klienten SKA redan skicka en fullständig
    // UTC-sträng (AdminPage.tsx konverterar via stockholmTime.ts innan
    // den skickar); det här är försvar i djupet.
    const parsedStartsAt = body.starts_at ? parseAdminDateTimeInput(body.starts_at) : null
    if (!parsedStartsAt) {
      return jsonResponse({ error: 'Ogiltigt datum/tid.' }, 400)
    }
    update.starts_at = parsedStartsAt
  }

  if (body.capacity !== undefined) {
    const capacity = Number(body.capacity)
    if (!Number.isInteger(capacity) || capacity < 0) {
      return jsonResponse({ error: 'Platsantal måste vara ett heltal >= 0.' }, 400)
    }
    if (capacity < current.sold_count) {
      return jsonResponse(
        { error: `Kapaciteten kan inte sättas lägre än antal sålda biljetter (${current.sold_count}).` },
        400,
      )
    }
    update.capacity = capacity
  }

  // Schemalagt biljettsläpp (ordern 2026-10-03, 1.3). Klientens UI går att
  // kringgå, så valideras här - MEN ett oförändrat värde (t.ex. en redan
  // passerad släpptid som skickas med rakt av från formuläret utan att
  // admin ändrat något) får finnas kvar som det är, se ordertexten.
  if (body.sales_open_at !== undefined) {
    if (body.sales_open_at === null) {
      update.sales_open_at = null
    } else {
      // steg 1b: samma tolkningsregel som starts_at ovan (naiv sträng =
      // Europe/Stockholm, Z/offset = som den är).
      const normalized = parseAdminDateTimeInput(body.sales_open_at)
      if (!normalized) {
        return jsonResponse({ error: 'Ogiltigt släppdatum/-tid.' }, 400)
      }
      const unchanged =
        current.sales_open_at !== null && new Date(current.sales_open_at).toISOString() === normalized
      if (!unchanged) {
        if (new Date(normalized) <= new Date()) {
          return jsonResponse(
            { error: 'Släppet måste ligga i framtiden. Välj Direkt för att öppna försäljningen nu.' },
            400,
          )
        }
        const effectiveStartsAt = body.starts_at !== undefined ? (update.starts_at as string) : current.starts_at
        if (effectiveStartsAt && new Date(normalized) >= new Date(effectiveStartsAt)) {
          return jsonResponse({ error: 'Släppet måste ligga före föreställningens start.' }, 400)
        }
      }
      update.sales_open_at = normalized
    }
  }

  if (body.waitlist_enabled !== undefined) {
    if (typeof body.waitlist_enabled !== 'boolean') {
      return jsonResponse({ error: 'waitlist_enabled måste vara true eller false.' }, 400)
    }
    update.waitlist_enabled = body.waitlist_enabled
  }

  const parsed = parseEventDetails(body)
  if (!parsed.ok) return jsonResponse({ error: parsed.error, code: parsed.code }, 400)
  const details = parsed.details
  if (details.city) {
    const known = await fetchKnownCities(supabase, auth.organizerId, eventId)
    if (known.error) return jsonResponse({ error: `Databasfel: ${known.error}` }, 500)
    details.city = canonicalCity(details.city, known.cities)
  }
  Object.assign(update, details)

  if (body.status !== undefined) {
    if (body.status !== 'draft' && body.status !== 'published') {
      return jsonResponse(
        { error: 'status måste vara "draft" eller "published" (använd admin-delete-event för att ställa in ett event).' },
        400,
      )
    }
    if (body.status === 'published') {
      // Effektivt datum efter DENNA request: antingen ett nytt starts_at
      // som skickas i samma anrop, eller det som redan ligger lagrat.
      // Ett dublicerat event (Tilläggsordern "Duplicera event"
      // 2026-08-05) skapas medvetet utan datum - samma spärr som redan
      // fanns för biljettyper gäller nu datumet också, annars skulle en
      // kopia kunna publiceras (och synas publikt) utan att någon
      // uttryckligen satt en tid för den. DB-constrainten
      // events_published_requires_starts_at fångar detta även om denna
      // kodväg missas, men felmeddelandet här är mycket tydligare för
      // adminanvändaren än ett rått databasfel.
      const effectiveStartsAt = body.starts_at !== undefined ? update.starts_at : current.starts_at
      if (!effectiveStartsAt) {
        return jsonResponse(
          { error: 'Eventet måste ha ett datum satt innan det kan publiceras.' },
          400,
        )
      }
      // Bara när eventet GÅR till publicerat: ett som redan är publicerat
      // ska gå att spara även om fälten är tomma (admin visar en påminnelse).
      if (current.status !== 'published') {
        const effective = { category: current.category, city: current.city, ...details }
        const missing = (['category', 'city'] as const).filter((field) => !effective[field])
        if (missing.length > 0) {
          const names = missing.map((field) => (field === 'category' ? 'kategori' : 'ort')).join(' och ')
          return jsonResponse(
            { error: `Fyll i ${names} innan eventet publiceras.`, code: 'PUBLISH_DETAILS_MISSING', missing },
            400,
          )
        }
      }
      const { count: ticketTypeCount, error: ticketTypeCountError } = await supabase
        .from('ticket_types')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
      if (ticketTypeCountError) {
        return jsonResponse({ error: `Databasfel: ${ticketTypeCountError.message}` }, 500)
      }
      if (!ticketTypeCount || ticketTypeCount === 0) {
        return jsonResponse(
          { error: 'Eventet måste ha minst en biljettyp innan det kan publiceras.' },
          400,
        )
      }
      // Stripe Connect-spärr (Tilläggsordern 2026-08-06, "Stripe Connect -
      // eget underkonto per arrangör"): en arrangör utan slutfört
      // Stripe-konto ska inte kunna publicera ett event som säljer
      // biljetter - annars skulle create-order senare behöva avvisa
      // ordern (samma spärr finns även DÄR som ett sista skyddsnät, se
      // create-order/index.ts), vilket vore ett betydligt sämre ställe
      // att upptäcka problemet på än redan vid publiceringsförsöket.
      const { data: organizerRow, error: organizerError } = await supabase
        .from('organizers')
        .select('stripe_onboarding_complete, payment_mode')
        .eq('id', auth.organizerId)
        .single()
      if (organizerError || !organizerRow) {
        return jsonResponse({ error: `Databasfel: ${organizerError?.message ?? 'okänt fel'}` }, 500)
      }
      // Gäller bara payment_mode='connect' (ordern 2026-10-01, A1) - en
      // 'direct'-arrangör tar betalt på plattformens eget konto och behöver
      // aldrig ett eget Connect-konto för att publicera.
      if (organizerRow.payment_mode !== 'direct' && !organizerRow.stripe_onboarding_complete) {
        return jsonResponse(
          {
            error:
              'Arrangören har inte anslutit ett Stripe-konto än. Anslut Stripe för att kunna publicera betalda event.',
          },
          400,
        )
      }
    }
    update.status = body.status
  }

  if (Object.keys(update).length === 0) {
    return jsonResponse({ error: 'Inga fält att uppdatera skickades.' }, 400)
  }

  const { data, error } = await supabase
    .from('events')
    .update(update)
    .eq('id', eventId)
    .select()
    .single()

  if (error) {
    return jsonResponse({ error: `Kunde inte uppdatera event: ${error.message}` }, 500)
  }

  const formattedEvent = {
    ...data,
    starts_at: toIso8601Seconds(data.starts_at),
    created_at: toIso8601Seconds(data.created_at),
  }

  return jsonResponse({ event: formattedEvent })
})
