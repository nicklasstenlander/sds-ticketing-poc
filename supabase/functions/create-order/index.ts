// create-order
//
// Publik funktion (anropas från /kop/:slug). Tar emot en KUNDVAGN - en
// eller flera rader, var och en en biljettyp + ett antal (t.ex. 2
// Ordinarie + 1 Barn i samma köp, se Tilläggsordern 2026-08-05 "Flera
// biljettyper i samma köp"). En valfri rabattkod tillämpas på hela
// kundvagnen. Reserverar kapacitet atomiskt för HELA kundvagnen i EN
// kontroll mot eventets delade pool (se rättelseordern 2026-08-05, delad
// kapacitetspool), skapar en order-header i status "pending" plus en
// order_items-rad per kundvagnsrad, och skapar en Stripe Checkout Session
// med flera line_items.
//
// Biljetter skapas INTE här längre - det görs först av stripe-webhook när
// betalningen faktiskt bekräftats (checkout.session.completed).
//
// Rabattkodens used_count ökas INTE här - bara vid bekräftad betalning (i
// stripe-webhook), annars skulle koden förbrukas av övergivna checkouts.
//
// Returnerar { checkout_url, order_id, expires_at } - frontenden gör en
// fullständig sidomdirigering (window.location.href) till checkout_url.
// order_id och expires_at (när Stripe-sessionen går ut) används av appen.
//
// Alla avslag har en stabil `code` bredvid den svenska texten i `error`.
// Appen styr på koden, webben visar texten. Lista i docs/APP_API.md.
import { captureEdgeException, instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { createStripeClient, CHECKOUT_EXPIRY_MINUTES } from '../_shared/stripe.ts'
import { calculatePlatformFee, readPlatformFeeFlatOre } from '../_shared/platformFee.ts'
import { formatStockholmDateTimeSv } from '../_shared/salesState.ts'
import { checkFreeTicketLimit } from '../_shared/freeTicketLimit.ts'
import { resolveTermsVersion } from '../_shared/termsVersions.ts'
import { MAX_TOTAL_QTY } from '../_shared/purchaseLimits.ts'
import { toIso8601Seconds } from '../_shared/time.ts'

interface CartItemInput {
  ticket_type_id?: string
  qty?: number
}

interface CreateOrderBody {
  slug?: string
  items?: CartItemInput[]
  name?: string
  email?: string
  discount_code?: string
  accepted_terms?: boolean
  // 'app' = köpet görs i Rideau-appen. Påverkar bara cancel_url.
  client?: string
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

interface DiscountCodeRow {
  id: string
  code: string
  discount_type: 'percent' | 'amount'
  value: number
  event_id: string | null
  organizer_id: string
  max_uses: number | null
  used_count: number
  valid_from: string | null
  valid_until: string | null
  active: boolean
}

interface CartLine {
  ticketTypeId: string
  name: string
  qty: number
  unitPriceOre: number
  vatRate: number
  unitPriceAfterOre: number
}

/** Validerar en rabattkod mot ett event. Returnerar ett köparvänligt
 * felmeddelande om koden inte gäller - ALDRIG tyst ignorerad.
 *
 * organizerId-kontrollen (Tilläggsordern 2026-08-05, "Flera arrangörer")
 * är den avgörande isoleringsspärren för GLOBALA koder (event_id === null):
 * utan den skulle en global kod skapad av arrangör A gälla rabatt på
 * arrangör B:s event också, bara för att event_id råkar vara null hos
 * koden. "Global" betyder alltså konsekvent "global inom den egna
 * arrangörens event", aldrig global över hela plattformen. Kontrollen
 * körs FÖRE event_id-kontrollen (som ändå aldrig kan slå till för en kod
 * som redan hör till fel arrangör) och oberoende av om koden är knuten
 * till ett specifikt event eller ej. */
function validateDiscountCode(code: DiscountCodeRow, eventId: string, eventOrganizerId: string): string | null {
  if (!code.active) return 'Rabattkoden är inte längre giltig.'
  if (code.organizer_id !== eventOrganizerId) {
    return 'Rabattkoden gäller inte för det här eventet.'
  }
  const now = Date.now()
  if (code.valid_from && now < Date.parse(code.valid_from)) {
    return 'Rabattkoden gäller inte ännu.'
  }
  if (code.valid_until && now > Date.parse(code.valid_until)) {
    return 'Rabattkoden har gått ut.'
  }
  if (code.max_uses !== null && code.used_count >= code.max_uses) {
    return 'Rabattkoden är slut (max antal användningar nått).'
  }
  if (code.event_id !== null && code.event_id !== eventId) {
    return 'Rabattkoden gäller inte för det här eventet.'
  }
  return null
}

/**
 * Applicerar en rabattkod på kundvagnens rader, i-place (sätter
 * unitPriceAfterOre på varje rad). Se Tilläggsordern avsnitt 3:
 *   - percent: samma procentsats på varje rads unit_price_ore direkt -
 *     exakt och radvis oberoende, ingen tvärradsreconciliation behövs.
 *   - amount: fördelas proportionellt mot varje rads andel av
 *     totalsumman. Radernas MÅL-rabatt (line-nivå, innan konvertering
 *     till ett enhetspris) avrundas med "störst rest"-metoden så att
 *     summan alltid exakt matchar discount_codes.value (fyllnadsöre
 *     läggs på den dyraste raden). Det målet konverteras sedan till ett
 *     enhetspris (radens rabatt / antal, avrundat) - i vanliga fall
 *     (jämna belopp, antal som går jämnt upp) blir resultatet identiskt;
 *     i extremfall med udda kombinationer kan enhetspriset avrunda bort
 *     enstaka ören jämfört med det exakta radmålet. Den faktiskt
 *     REALISERADE rabatten (vad kunden faktiskt debiteras mindre) räknas
 *     alltid ärligt ut i efterhand från de färdiga enhetspriserna, se
 *     discountAmountOre i anropande kod - ingen risk för att
 *     bokföringen och det som faktiskt debiterats går isär.
 */
function applyDiscountToLines(lines: CartLine[], code: DiscountCodeRow): void {
  if (code.discount_type === 'percent') {
    for (const line of lines) {
      line.unitPriceAfterOre = Math.round((line.unitPriceOre * (100 - code.value)) / 100)
    }
    return
  }

  // amount
  const totalSubtotal = lines.reduce((sum, l) => sum + l.unitPriceOre * l.qty, 0)
  if (totalSubtotal <= 0) {
    for (const line of lines) line.unitPriceAfterOre = line.unitPriceOre
    return
  }

  const lineTargets = lines.map((l) => Math.floor((code.value * (l.unitPriceOre * l.qty)) / totalSubtotal))
  const distributed = lineTargets.reduce((sum, v) => sum + v, 0)
  const remainder = code.value - distributed
  if (remainder > 0) {
    let priciestIdx = 0
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].unitPriceOre > lines[priciestIdx].unitPriceOre) priciestIdx = i
    }
    lineTargets[priciestIdx] += remainder
  }

  lines.forEach((line, i) => {
    const perUnitDiscount = Math.round(lineTargets[i] / line.qty)
    line.unitPriceAfterOre = Math.max(0, line.unitPriceOre - perUnitDiscount)
  })
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  let body: CreateOrderBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.', code: 'INVALID_REQUEST' }, 400)
  }

  const slug = (body.slug ?? '').trim()
  const buyerName = (body.name ?? '').trim()
  const buyerEmail = (body.email ?? '').trim().toLowerCase()
  const discountCodeInput = (body.discount_code ?? '').trim()
  const acceptedTerms = body.accepted_terms === true
  const rawItems = Array.isArray(body.items) ? body.items : []

  if (!slug) return jsonResponse({ error: 'Event saknas.', code: 'INVALID_REQUEST' }, 400)
  if (!buyerName) return jsonResponse({ error: 'Namn krävs.', code: 'NAME_REQUIRED' }, 400)
  if (!EMAIL_REGEX.test(buyerEmail)) {
    return jsonResponse({ error: 'Ogiltig e-postadress.', code: 'EMAIL_INVALID' }, 400)
  }
  if (rawItems.length === 0) {
    return jsonResponse({ error: 'Kundvagnen är tom - välj minst en biljett.', code: 'CART_EMPTY' }, 400)
  }

  const parsedItems: { ticketTypeId: string; qty: number }[] = []
  const seenTicketTypeIds = new Set<string>()
  for (const item of rawItems) {
    const ticketTypeId = (item.ticket_type_id ?? '').trim()
    const qty = Number(item.qty)
    if (!ticketTypeId) return jsonResponse({ error: 'ticket_type_id saknas på en rad.', code: 'INVALID_REQUEST' }, 400)
    if (!Number.isInteger(qty) || qty < 1) {
      return jsonResponse({ error: 'Antal måste vara ett heltal >= 1 på varje rad.', code: 'INVALID_REQUEST' }, 400)
    }
    if (seenTicketTypeIds.has(ticketTypeId)) {
      return jsonResponse({ error: 'En biljettyp kan bara förekomma en gång i kundvagnen.', code: 'INVALID_REQUEST' }, 400)
    }
    seenTicketTypeIds.add(ticketTypeId)
    parsedItems.push({ ticketTypeId, qty })
  }

  const totalQty = parsedItems.reduce((sum, i) => sum + i.qty, 0)
  if (totalQty > MAX_TOTAL_QTY) {
    return jsonResponse({ error: `Max ${MAX_TOTAL_QTY} biljetter per köp.`, code: 'TOO_MANY_TICKETS' }, 400)
  }

  const frontendBaseUrl = (Deno.env.get('FRONTEND_BASE_URL') ?? '').replace(/\/+$/, '')
  if (!frontendBaseUrl) {
    return jsonResponse({ error: 'FRONTEND_BASE_URL är inte konfigurerad på servern.', code: 'SERVER_ERROR' }, 500)
  }

  const supabase = createAdminClient()

  const { data: event, error: eventError } = await supabase
    .from('events')
    .select('id, slug, title, venue, starts_at, status, organizer_id, sales_open_at, archived_at')
    .eq('slug', slug)
    .maybeSingle()

  if (eventError) {
    return jsonResponse({ error: `Databasfel: ${eventError.message}`, code: 'SERVER_ERROR' }, 500)
  }
  // archived_at (ordern "Arkiv för ordrar och event" 2026-10-12): samma
  // 404 som "hittades inte" - service role kringgår RLS, så detta MÅSTE
  // kontrolleras explicit här (ett direktanrop till funktionen skulle
  // annars kunna köpa biljetter till ett event köpsidan inte ens kan visa,
  // se RLS-policyn på events i 20261012010000_archive.sql).
  if (!event || event.status !== 'published' || event.archived_at) {
    return jsonResponse({ error: 'Eventet hittades inte.', code: 'EVENT_NOT_FOUND' }, 404)
  }

  // Schemalagt biljettsläpp (ordern 2026-10-03, 1.3) - den RIKTIGA spärren.
  // Klientens nedräkning/UI går att kringgå (direktanrop mot funktionen),
  // så detta MÅSTE kontrolleras här, FÖRE kapacitetsreservationen och
  // före alla Stripe-anrop - annars skulle ett nekat anrop ändå hinna
  // reservera platser eller skapa en order/session innan avslaget.
  if (event.sales_open_at && new Date(event.sales_open_at) > new Date()) {
    return jsonResponse(
      {
        error: `Biljetterna släpps ${formatStockholmDateTimeSv(event.sales_open_at)}.`,
        code: 'SALES_NOT_OPEN',
        sales_open_at: event.sales_open_at,
      },
      409,
    )
  }

  // Föreställningen har börjat/ägt rum: stäng försäljningen. Ligger FÖRE
  // kapacitetsreservationen och alla Stripe-anrop av samma skäl som
  // sales_open_at-spärren ovan - en gammal länk eller flik får inte kunna
  // köpa biljetter till något som redan hänt.
  if (event.starts_at && new Date(event.starts_at) <= new Date()) {
    return jsonResponse(
      { error: 'Den här föreställningen har redan ägt rum.', code: 'EVENT_ENDED' },
      409,
    )
  }

  // Stripe Connect-spärr (Tilläggsordern 2026-08-06, "Stripe Connect -
  // eget underkonto per arrangör"), ordertextens avsnitt 4: ett sista
  // skyddsnät utöver publiceringsspärren i admin-update-event, ifall
  // något event av någon anledning ändå är publicerat utan en arrangör
  // med slutfört Stripe-konto (t.ex. om onboardingen slutförts och sedan
  // återkallats hos Stripe). Avvisar hellre ordern här än att skapa en
  // Checkout Session som skulle misslyckas hos Stripe med ett mycket
  // otydligare fel för köparen.
  //
  // Medveten avvikelse från ordertextens avsnitt 6 ("gör Connect-fälten
  // valfria först, fallback till det delade kontot"): DoD-punkt 5 kräver
  // uttryckligen att ett direkt API-anrop INTE ska kunna kringgå denna
  // spärr, vilket en fallback till plattformens delade konto skulle göra.
  // Migreringen hanteras istället operationellt - SDS och Testscenen
  // Stripe-anslöts aktivt i samma veva som denna spärr driftsattes (se
  // README avsnitt 8b), inte via en kodmässig fallback-väg.
  const { data: organizer, error: organizerError } = await supabase
    .from('organizers')
    .select('id, slug, stripe_account_id, stripe_onboarding_complete, payment_mode, terms_url')
    .eq('id', event.organizer_id)
    .single()

  if (organizerError || !organizer) {
    return jsonResponse({ error: `Databasfel: ${organizerError?.message ?? 'okänt fel'}`, code: 'SERVER_ERROR' }, 500)
  }

  // Köpvillkor (ordern 2026-10-03, A6) - gäller bara arrangörer med satt
  // terms_url. Klientens kryssruta går att kringgå, så detta MÅSTE
  // kontrolleras här, före allt annat som skulle reservera platser, skapa
  // en order eller anropa Stripe. Saknar arrangören terms_url: fältet
  // ignoreras helt, oförändrat beteende.
  const requiresTerms = Boolean(organizer.terms_url)
  if (requiresTerms && !acceptedTerms) {
    return jsonResponse({ error: 'Du måste godkänna köpvillkoren för att fortsätta.', code: 'TERMS_NOT_ACCEPTED' }, 400)
  }

  const isDirectPayment = organizer.payment_mode === 'direct'
  // Connect-spärren gäller bara payment_mode='connect' (ordern "Rideau
  // skarpt för SDS vinterföreställning" 2026-10-01, A1) - en 'direct'-
  // arrangör tar betalt på plattformens eget konto och behöver aldrig ett
  // eget Connect-konto.
  if (!isDirectPayment && (!organizer.stripe_account_id || !organizer.stripe_onboarding_complete)) {
    return jsonResponse(
      { error: 'Arrangören kan inte ta emot betalningar just nu. Försök igen senare.', code: 'PAYMENTS_UNAVAILABLE' },
      409,
    )
  }

  const { data: ticketTypeRows, error: ticketTypesError } = await supabase
    .from('ticket_types')
    .select('id, event_id, name, price_ore, vat_rate')
    .in(
      'id',
      parsedItems.map((i) => i.ticketTypeId),
    )

  if (ticketTypesError) {
    return jsonResponse({ error: `Databasfel: ${ticketTypesError.message}`, code: 'SERVER_ERROR' }, 500)
  }

  const ticketTypeById = new Map((ticketTypeRows ?? []).map((t) => [t.id, t]))
  const lines: CartLine[] = []
  for (const item of parsedItems) {
    const tt = ticketTypeById.get(item.ticketTypeId)
    if (!tt || tt.event_id !== event.id) {
      return jsonResponse({ error: 'En eller flera biljettyper hittades inte för det här eventet.', code: 'TICKET_TYPE_NOT_FOUND' }, 404)
    }
    lines.push({
      ticketTypeId: tt.id,
      name: tt.name,
      qty: item.qty,
      unitPriceOre: tt.price_ore,
      vatRate: tt.vat_rate,
      unitPriceAfterOre: tt.price_ore,
    })
  }

  // Skydd mot att gratisbiljetter fyller en föreställning (ordern
  // 2026-10-07) - FÖRE kapacitetsreservationen och FÖRE alla Stripe-
  // anrop, så ett nekat anrop varken reserverar platser eller skapar
  // någon order/session. Använder lines[].unitPriceOre (biljettypens
  // ORDINARIE ticket_types.price_ore, satt direkt ovan) - INTE
  // unitPriceAfterOre, som fortfarande är oförändrad här (rabattkoden
  // tillämpas längre ner) men för tydlighetens skull: även om den redan
  // vore rabatterad skulle checkFreeTicketLimit aldrig få den skickad,
  // exakt enligt ordertextens definition ("Rabattkoder ändrar inte
  // detta - en betald typ med 100% kod räknas som betald typ").
  const freeTicketCheck = checkFreeTicketLimit(lines.map((l) => ({ priceOre: l.unitPriceOre, qty: l.qty })))
  if (!freeTicketCheck.ok) {
    return jsonResponse({ code: freeTicketCheck.code, error: freeTicketCheck.error }, 409)
  }

  // Rabattkod - valfri, tillämpas på hela kundvagnen. Ogiltig/utgången/
  // slut kod ger 400 med ett tydligt felmeddelande, aldrig tyst ignorerad.
  let discountCode: DiscountCodeRow | null = null
  if (discountCodeInput) {
    const { data: codeRow, error: codeError } = await supabase
      .from('discount_codes')
      .select(
        'id, code, discount_type, value, event_id, organizer_id, max_uses, used_count, valid_from, valid_until, active',
      )
      .ilike('code', discountCodeInput)
      .maybeSingle()

    if (codeError) {
      return jsonResponse({ error: `Databasfel: ${codeError.message}`, code: 'SERVER_ERROR' }, 500)
    }
    if (!codeRow) {
      return jsonResponse({ error: 'Rabattkoden finns inte.', code: 'DISCOUNT_INVALID' }, 400)
    }
    const validationError = validateDiscountCode(codeRow as DiscountCodeRow, event.id, event.organizer_id)
    if (validationError) {
      return jsonResponse({ error: validationError, code: 'DISCOUNT_INVALID' }, 400)
    }
    discountCode = codeRow as DiscountCodeRow
    applyDiscountToLines(lines, discountCode)
  }

  const totalOre = lines.reduce((sum, l) => sum + l.unitPriceAfterOre * l.qty, 0)
  const discountAmountOre = lines.reduce(
    (sum, l) => sum + (l.unitPriceOre - l.unitPriceAfterOre) * l.qty,
    0,
  )

  // Plattformsavgift (Tilläggsordern 2026-08-07) - beräknas HÄR, före
  // ordern skapas, så att beloppet kan SNAPSHOTAS på orders-raden precis
  // som total_ore/discount_amount_ore. Rabattkoder påverkar aldrig detta
  // belopp - räknas alltid från totalQty/totalOre (post-rabatt biljett-
  // summa i percent-läget, men själva antalet i flat-läget), aldrig från
  // rabattbeloppet. Gäller BÅDA lägena (regressionstest, ordertextens
  // punkt 6) - inte bara den nya flat-modellen.
  //
  // 'direct'-läget (ordern 2026-10-01, A1) tar aldrig ut någon
  // plattformsavgift - explicit noll, inte null, så snapshoten är
  // entydig och platform-export-revenue kan filtrera bort den precis som
  // en vanlig nollbeloppsorder.
  const platformFee = isDirectPayment
    ? { mode: 'percent' as const, feeOre: 0, feeVatOre: 0, feeNetOre: 0 }
    : calculatePlatformFee({ totalQty, ticketSubtotalOre: totalOre })

  // Atomisk kapacitetsreservation för HELA kundvagnen i en enda kontroll
  // mot eventets delade pool - nekas hela ordern om totalen inte får
  // plats, även om en enskild rad för sig hade fått plats.
  const itemsJson = parsedItems.map((i) => ({ ticket_type_id: i.ticketTypeId, qty: i.qty }))
  const { data: reserved, error: reserveError } = await supabase.rpc('reserve_shared_capacity_multi', {
    p_event_id: event.id,
    p_items: itemsJson,
    p_total_qty: totalQty,
  })

  if (reserveError) {
    return jsonResponse({ error: `Kunde inte reservera platser: ${reserveError.message}`, code: 'SERVER_ERROR' }, 500)
  }
  if (!reserved || reserved.length === 0) {
    return jsonResponse({ error: 'slutsålt', code: 'SOLD_OUT' }, 409)
  }

  const expiresAt = new Date(Date.now() + CHECKOUT_EXPIRY_MINUTES * 60 * 1000)

  // orders är numera en header - ticket_type_id/price_ore/vat_rate/qty
  // lämnas null (de finns kvar i schemat bara för historiska,
  // förkundvagns-ordrar). total_ore + order_items är sanningen för nya
  // köp.
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      event_id: event.id,
      buyer_name: buyerName,
      buyer_email: buyerEmail,
      status: 'pending',
      total_ore: totalOre,
      expires_at: expiresAt.toISOString(),
      discount_code_id: discountCode?.id ?? null,
      discount_amount_ore: discountAmountOre,
      platform_fee_ore: platformFee.feeOre,
      platform_fee_vat_ore: platformFee.feeVatOre,
      // Snapshot av villkorsgodkännandet (A6) - samma princip som pris/moms:
      // vad som gällde VID KÖPET, inte en referens som kan ändras i
      // efterhand. Null för ordrar där arrangören saknade terms_url.
      terms_accepted_at: requiresTerms ? new Date().toISOString() : null,
      terms_url: requiresTerms ? organizer.terms_url : null,
      // Versionsspår (uppföljning 2026-10-12, orders.terms_version - se
      // 20261012000000_order_terms_version.sql) - BESTÄMD AV SERVERN via
      // _shared/termsVersions.ts, aldrig av klienten (en direkt POST
      // skulle annars kunna skicka vilket värde som helst). Null om
      // arrangören saknar en registrerad version där, oavsett terms_url.
      terms_version: requiresTerms ? resolveTermsVersion(organizer.slug) : null,
    })
    .select()
    .single()

  async function rollbackCapacity() {
    await supabase.rpc('release_shared_capacity_multi', {
      p_event_id: event.id,
      p_items: itemsJson,
      p_total_qty: totalQty,
    })
  }

  if (orderError || !order) {
    await rollbackCapacity()
    return jsonResponse({ error: `Kunde inte skapa order: ${orderError?.message}`, code: 'SERVER_ERROR' }, 500)
  }

  const { error: itemsError } = await supabase.from('order_items').insert(
    lines.map((l) => ({
      order_id: order.id,
      ticket_type_id: l.ticketTypeId,
      qty: l.qty,
      unit_price_ore: l.unitPriceAfterOre,
      // list_price_ore (ordern "Skannern ska visa vilken typ av biljett
      // som skannas" 2026-10-07, A2) - radens pris FÖRE rabattkoden, se
      // migrationen 20261007000100. Skiljer en genuint gratis biljettyp
      // från en som blev gratis via en 100%-kod (scan-ticket använder
      // ALDRIG unit_price_ore för "är gratis"-frågan, bara detta fält).
      list_price_ore: l.unitPriceOre,
      vat_rate: l.vatRate,
    })),
  )

  if (itemsError) {
    await supabase.from('orders').delete().eq('id', order.id)
    await rollbackCapacity()
    return jsonResponse({ error: `Kunde inte skapa orderrader: ${itemsError.message}`, code: 'SERVER_ERROR' }, 500)
  }

  // Skapa Stripe Checkout Session (Test mode - se _shared/stripe.ts) - ett
  // line_item per kundvagnsrad, med biljettypens namn i product_data.name.
  // application_fee_amount = platformFee.feeOre, beräknat ovan - EXAKT
  // samma belopp som togs ut innan denna order (uträkningen är oförändrad,
  // bara hur den sparas/bokförs efteråt är nytt).
  let session
  try {
    const stripe = createStripeClient()
    session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        customer_email: buyerEmail,
        client_reference_id: order.id,
        line_items: [
          ...lines.map((l) => ({
            quantity: l.qty,
            price_data: {
              currency: 'sek',
              unit_amount: l.unitPriceAfterOre,
              product_data: {
                name: `${event.title} — ${l.name}`,
                description: event.venue ? `${event.venue}` : undefined,
              },
            },
          })),
          // Serviceavgift som egen synlig rad - ENDAST i flat_per_ticket-
          // läget (ordertextens avsnitt 2). I percent-läget syns ingen
          // egen rad - avgiften ligger kvar inbakad i biljettpriset, precis
          // som tidigare.
          ...(platformFee.mode === 'flat_per_ticket'
            ? [
                {
                  quantity: totalQty,
                  price_data: {
                    currency: 'sek',
                    unit_amount: readPlatformFeeFlatOre(),
                    product_data: {
                      name: 'Serviceavgift',
                    },
                  },
                },
              ]
            : []),
        ],
        expires_at: Math.floor(expiresAt.getTime() / 1000),
        success_url: `${frontendBaseUrl}/#/kop/${event.slug}/klar?order=${order.id}`,
        // Appen visar Stripe i ett eget fönster. Tillbaka-länken går då till
        // en sida som ber köparen stänga fönstret, i stället för till
        // webbens köpsida där hen skulle kunna börja ett andra köp.
        cancel_url: body.client === 'app' ? `${frontendBaseUrl}/kop-avbrutet/` : `${frontendBaseUrl}/#/kop/${event.slug}`,
        metadata: {
          order_id: order.id,
          event_id: event.id,
        },
        // 'direct'-läget (A1) skickar ALDRIG payment_intent_data hit - ingen
        // application_fee_amount finns att dra, betalningen tas redan på
        // plattformens eget konto.
        ...(isDirectPayment
          ? {}
          : {
              payment_intent_data: {
                application_fee_amount: platformFee.feeOre,
              },
            }),
      },
      // 'direct'-läget skapar sessionen på plattformens eget Stripe-konto
      // (ingen stripeAccount-option) - 'connect' oförändrat, på arrangörens
      // eget underkonto.
      isDirectPayment ? undefined : { stripeAccount: organizer.stripe_account_id },
    )
  } catch (err) {
    await supabase.from('order_items').delete().eq('order_id', order.id)
    await supabase.from('orders').delete().eq('id', order.id)
    await rollbackCapacity()
    const message = err instanceof Error ? err.message : 'Okänt Stripe-fel.'
    await captureEdgeException(err)
    return jsonResponse({ error: `Kunde inte skapa Stripe Checkout-session: ${message}`, code: 'PAYMENT_ERROR' }, 502)
  }

  if (!session.url) {
    await supabase.from('order_items').delete().eq('order_id', order.id)
    await supabase.from('orders').delete().eq('id', order.id)
    await rollbackCapacity()
    await captureEdgeException(new Error('Stripe returnerade ingen checkout-URL.'))
    return jsonResponse({ error: 'Stripe returnerade ingen checkout-URL.', code: 'PAYMENT_ERROR' }, 502)
  }

  const { error: updateError } = await supabase
    .from('orders')
    .update({ stripe_session_id: session.id })
    .eq('id', order.id)

  if (updateError) {
    return jsonResponse({ error: `Kunde inte spara Stripe-session: ${updateError.message}`, code: 'SERVER_ERROR' }, 500)
  }

  return jsonResponse(
    {
      checkout_url: session.url,
      order_id: order.id,
      expires_at: toIso8601Seconds(new Date(session.expires_at * 1000)),
    },
    200,
  )
})
