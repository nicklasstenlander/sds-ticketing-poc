// admin-split-order
//
// Delar en betald order i två (2026-12): valda biljetter bryts ut till en
// ny order, som kan få en egen mottagare och/eller flyttas direkt till en
// annan speltid av samma föreställning. Själva delningen (och flytten) är
// atomär i databasfunktionen split_paid_order (se migrationen
// 20261221220158) - den här funktionen sköter behörighet, gratisbiljetts-
// regeln, biljettkoder och mejlen.
//
// POST {
//   order_id,
//   ticket_ids: string[],          biljetterna som bryts ut
//   target_event_id?: string,      flytta den nya delen hit (annars samma speltid)
//   new_buyer_name?: string,       ny mottagare för den nya delen (båda eller inget)
//   new_buyer_email?: string,
//   send_email?: boolean           standard true - mejla båda ordrarna
// }
//
// Svar:
//   200 { result: 'split', new_order_id, moved, ticket_count, emails: { original, new } }
//       emails.* är true/false när mejl skickades, null när send_email=false
//   400 felaktig begäran
//   404 ordern hittas inte (fel arrangör/status/arkiverad - avslöjar inte vilket)
//   409 { error, code } - delningen gick inte (se OUTCOME_MESSAGES)
//
// Mejlen: misslyckas ett mejl är delningen ändå genomförd (emails.*=false)
// - admin kan då använda "Skicka biljetter igen" på ordern.
//
// Loggar bara order-id och utfall - aldrig namn eller e-post.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { generateTicketCode } from '../_shared/base32.ts'
import { isSingleValidEmail } from './emailValidation.ts'
import { checkFreeTicketLimit, type FreeTicketLine } from '../_shared/freeTicketLimit.ts'
import { buyerErasedResponse } from '../_shared/buyerErased.ts'
import { sendOrderTickets } from '../_shared/sendOrderTickets.ts'

interface SplitBody {
  order_id?: string
  ticket_ids?: unknown
  target_event_id?: string | null
  new_buyer_name?: string | null
  new_buyer_email?: string | null
  send_email?: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_NAME_LENGTH = 200

const OUTCOME_MESSAGES: Record<string, string> = {
  no_tickets: 'Välj minst en biljett att dela av.',
  invalid_tickets: 'Någon av de valda biljetterna finns inte längre på ordern eller är redan incheckad.',
  all_tickets: 'Minst en biljett måste bli kvar på ordern. Använd "Flytta" för att flytta hela ordern.',
  inconsistent: 'Ordern kan inte delas (orderraderna stämmer inte med biljetterna).',
  move_same_event: 'Den nya delen ligger redan på den speltiden.',
  move_invalid_target: 'Den nya delen kan bara flyttas till en annan publicerad speltid av samma föreställning.',
  move_checked_in: 'Minst en av biljetterna är redan incheckad och kan inte flyttas.',
  move_type_mismatch: 'Speltiden saknar en biljettyp med samma namn - lägg till den först.',
  move_no_capacity: 'Det finns inte plats för biljetterna på den speltiden.',
}

function single<T>(rel: T | T[] | null): T | null {
  if (Array.isArray(rel)) return rel[0] ?? null
  return rel
}

function toFreeTicketLines(prices: number[]): FreeTicketLine[] {
  return prices.map((priceOre) => ({ priceOre, qty: 1 }))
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

  let body: SplitBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }

  const orderId = (body.order_id ?? '').trim()
  if (!UUID_PATTERN.test(orderId)) {
    return jsonResponse({ error: 'order_id krävs.' }, 400)
  }

  if (!Array.isArray(body.ticket_ids) || body.ticket_ids.length === 0) {
    return jsonResponse({ error: 'Välj minst en biljett att dela av.' }, 400)
  }
  const ticketIds = [...new Set(body.ticket_ids.map((id) => String(id).trim()))]
  if (ticketIds.some((id) => !UUID_PATTERN.test(id))) {
    return jsonResponse({ error: 'ticket_ids måste vara biljett-id:n.' }, 400)
  }

  const targetEventId = (body.target_event_id ?? '').trim() || null
  if (targetEventId && !UUID_PATTERN.test(targetEventId)) {
    return jsonResponse({ error: 'target_event_id är ogiltigt.' }, 400)
  }

  const newBuyerName = (body.new_buyer_name ?? '').trim() || null
  const newBuyerEmail = (body.new_buyer_email ?? '').trim() || null
  if ((newBuyerName === null) !== (newBuyerEmail === null)) {
    return jsonResponse({ error: 'Ange både namn och e-post för den nya mottagaren, eller inget av dem.' }, 400)
  }
  if (newBuyerName && newBuyerName.length > MAX_NAME_LENGTH) {
    return jsonResponse({ error: 'Namnet är för långt.' }, 400)
  }
  if (newBuyerEmail && !isSingleValidEmail(newBuyerEmail)) {
    return jsonResponse({ error: 'E-postadressen till den nya mottagaren är ogiltig.' }, 400)
  }

  const sendEmail = body.send_email !== false

  const supabase = createAdminClient()

  // Ägarskap + gratisbiljettsregeln. Ägarskapet och biljetternas status
  // kontrolleras igen, låst, i split_paid_order - det här är för att svara
  // 404 tidigt och för att kunna tillämpa samma regel som vid köpet på
  // BÅDA ordrarna som blir resultatet.
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, status, archived_at, buyer_erased_at, discount_amount_ore, events!inner(organizer_id)')
    .eq('id', orderId)
    .maybeSingle()
  if (orderError) {
    return jsonResponse({ error: `Databasfel: ${orderError.message}` }, 500)
  }
  const orderEvent = order ? single(order.events) : null
  if (!order || !orderEvent || orderEvent.organizer_id !== auth.organizerId || order.status !== 'paid' || order.archived_at) {
    return jsonResponse({ error: 'Ordern hittades inte.' }, 404)
  }
  if (order.buyer_erased_at) return buyerErasedResponse('Ordern går inte att dela.')

  // Priset VID KÖPET (order_items), inte biljettypens nuvarande pris - det
  // kan ha ändrats sedan dess, och då skulle en gratisbiljett kunna räknas
  // som betald eller tvärtom.
  const { data: orderItems, error: itemsError } = await supabase
    .from('order_items')
    .select('ticket_type_id, unit_price_ore, list_price_ore')
    .eq('order_id', orderId)
  if (itemsError) {
    return jsonResponse({ error: `Databasfel: ${itemsError.message}` }, 500)
  }

  // Äldre köp (före 20261007000100) saknar ordinarie pris på raderna. Med
  // rabattkod går rabatten då inte att fördela rätt mellan ordrarna.
  if ((order.discount_amount_ore ?? 0) > 0 && (orderItems ?? []).some((i) => i.list_price_ore === null)) {
    return jsonResponse(
      {
        error: 'Ordern är ett äldre köp med rabattkod där ordinarie pris inte sparades. Den kan inte delas automatiskt.',
        code: 'legacy_discount',
      },
      409,
    )
  }
  // Utan rabatt är unit_price_ore = ordinarie pris, så reserven är exakt.
  const purchasePrice = new Map<string, number>(
    (orderItems ?? []).map((i) => [i.ticket_type_id, i.list_price_ore ?? i.unit_price_ore]),
  )

  const { data: orderTickets, error: ticketsError } = await supabase
    .from('tickets')
    .select('id, ticket_type_id')
    .eq('order_id', orderId)
    .neq('status', 'void')
  if (ticketsError) {
    return jsonResponse({ error: `Databasfel: ${ticketsError.message}` }, 500)
  }
  const selected = new Set(ticketIds)
  const newPrices: number[] = []
  const remainingPrices: number[] = []
  for (const t of orderTickets ?? []) {
    const price = purchasePrice.get(t.ticket_type_id) ?? 0
    if (selected.has(t.id)) newPrices.push(price)
    else remainingPrices.push(price)
  }
  // Valda biljetter som inte finns på ordern ger invalid_tickets i
  // databasfunktionen - regeln kontrolleras bara när urvalet är komplett.
  if (newPrices.length === ticketIds.length && remainingPrices.length > 0) {
    for (const [label, prices] of [['Den nya delen', newPrices], ['Det som blir kvar på ordern', remainingPrices]] as const) {
      const check = checkFreeTicketLimit(toFreeTicketLines(prices))
      if (!check.ok) {
        return jsonResponse({ error: `${label}: ${check.error}`, code: check.code }, 409)
      }
    }
  }

  const ticketCodes = targetEventId ? ticketIds.map(() => generateTicketCode()) : null

  const { data: splitRow, error: splitError } = await supabase
    .rpc('split_paid_order', {
      p_order_id: orderId,
      p_ticket_ids: ticketIds,
      p_organizer_id: auth.organizerId,
      p_split_by: auth.userId,
      p_new_buyer_name: newBuyerName,
      p_new_buyer_email: newBuyerEmail,
      p_target_event_id: targetEventId,
      p_ticket_codes: ticketCodes,
    })
    .maybeSingle()
  if (splitError) {
    return jsonResponse({ error: `Kunde inte dela ordern: ${splitError.message}` }, 500)
  }
  const split = splitRow as unknown as {
    outcome: string
    new_order_id: string | null
    tickets: { id: string; ticket_code: string; ticket_type_id: string }[] | null
  } | null

  if (!split || split.outcome === 'not_found') {
    return jsonResponse({ error: 'Ordern hittades inte.' }, 404)
  }
  if (split.outcome !== 'split' || !split.new_order_id) {
    return jsonResponse(
      { error: OUTCOME_MESSAGES[split.outcome] ?? 'Ordern kunde inte delas.', code: split.outcome },
      409,
    )
  }
  const newOrderId = split.new_order_id
  console.log(
    `admin-split-order: order ${orderId} delad, ${ticketIds.length} biljett(er) till ${newOrderId}${targetEventId ? `, flyttad till ${targetEventId}` : ''}.`,
  )

  // --- Från och med här är delningen genomförd. Fel nedan ger
  // emails.*=false, aldrig ett felsvar - admin kan skicka om. ---
  let emails: { original: boolean | null; new: boolean | null } = { original: null, new: null }
  if (sendEmail) {
    const send = (id: string) =>
      sendOrderTickets(supabase, id).catch((err) => {
        console.error('admin-split-order: kunde inte skicka biljetter för order', id, err instanceof Error ? err.message : err)
        return false
      })
    // I tur och ordning - samma mottagare får annars två mejl i samma
    // sekund, och ett fel i det ena ska inte stoppa det andra.
    emails = { new: await send(newOrderId), original: await send(orderId) }
  }

  return jsonResponse({
    result: 'split',
    new_order_id: newOrderId,
    moved: targetEventId !== null,
    ticket_count: split.tickets?.length ?? ticketIds.length,
    emails,
  })
})
