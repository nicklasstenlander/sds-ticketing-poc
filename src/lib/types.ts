export type EventStatus = 'draft' | 'published' | 'cancelled'

export interface EventRow {
  id: string
  slug: string
  title: string
  venue: string | null
  // Showinformation som visas på biljettsidan (fri text, radbrytningar bevaras).
  description: string | null
  // Nullable: ett dublicerat event (Tilläggsordern "Duplicera event"
  // 2026-08-05) skapas MEDVETET utan datum - status='draft' garanterar
  // (både i kod och som DB-constraint, se migrationen) att ett event
  // utan datum aldrig kan publiceras eller visas i den publika listan,
  // så publika sidor (EventsPage/PurchasePage) ser i praktiken aldrig
  // null här - bara admin-vyerna behöver hantera det.
  starts_at: string | null
  status: EventStatus
  created_at: string
  // Schemalagt biljettsläpp (ordern 2026-10-03) - satt och i framtiden
  // betyder eventet syns men går inte att köpa än, se src/lib/salesState.ts.
  // null = dagens beteende, köp möjligt direkt.
  sales_open_at: string | null
  // Delad kapacitetspool (rättelseordern 2026-08-05) - eventet har ETT
  // totalt platsantal som alla biljettyper delar, inte en egen kapacitet
  // per typ.
  capacity: number
  sold_count: number
  // Affischer (Tilläggsordern 2026-08-05) - nullable, ett event kan
  // publiceras utan affisch.
  poster_landscape_url: string | null
  poster_portrait_url: string | null
  // Arkiv (ordern "Arkiv för ordrar och event" 2026-10-12) - satt om
  // eventet är arkiverat. Publika sidor (EventsPage/PurchasePage) ser i
  // praktiken aldrig ett satt värde här (RLS filtrerar bort arkiverade
  // event helt, se 20261012010000_archive.sql), bara admin-vyerna.
  archived_at: string | null
  archived_by: string | null
  archived_reason: ArchivedReason | null
  // Väntelista när speltiden är slutsåld (2026-11). Valfri tills
  // migrationen 20261109020000_waitlist.sql är körd.
  waitlist_enabled?: boolean
  // Rideau 2.0, fas 3B. category är en kod ur _shared/eventCategories.ts.
  // null på event som skapades innan fälten fanns.
  category: string | null
  city: string | null
  family_friendly: boolean
}

export type ArchivedReason = 'test' | 'hidden'

// Publika sidor (EventsPage, PurchasePage) joinar organizers(name) via
// PostgREST-embedding för att visa vilken arrangör som står bakom eventet
// (Tilläggsordern 2026-08-05, "Flera arrangörer") - PostgREST returnerar
// en relation, inte ett skalärt fält, därför en egen typ istället för att
// lägga organizer_name direkt på EventRow (som gäller admin-anrop där
// namnet inte hämtas alls).
export interface EventOrganizerRelation {
  name: string
  // Köpvillkor (ordern 2026-10-03, A6) - bara satt för arrangörer som
  // kräver godkännande på köpsidan. null/tom = ingen kryssruta visas.
  terms_url: string | null
  // Arrangörens egen slug (ordern "Köpvillkor som egen sida i Rideau"
  // 2026-10-07, punkt 3) - används för att länka footerns "Köpvillkor"
  // till /villkor/:slug utan att hårdkoda vilken arrangör sidan gäller.
  slug: string
}

export interface TicketTypeSummary {
  ticket_type_count: number
  min_price_ore: number | null
  max_price_ore: number | null
}

// Admin-events/admin-event-tickets kompletterar EventRow med denna
// aggregerade sammanfattning över eventets biljettyper (bara pris/antal
// typer - kapacitet/sålt finns redan direkt på EventRow, se ovan).
export interface AdminEventRow extends EventRow {
  ticket_types_summary: TicketTypeSummary
  // order_count (ordern 2026-10-12) - ALLA ordrar oavsett status, avgör
  // i UI:t om "Radera" ska visas alls (bara draft+0 ordrar är raderbart,
  // se admin-delete-event) eller om det måste bli "Arkivera" istället.
  order_count: number
  // Intäkt (Översikt, 2026-11) - betalda ordrar, snapshotpris inkl. moms,
  // 'test'-arkiverade utesluts; netto = exkl. moms. Se
  // supabase/functions/admin-events/revenue.ts. Valfria tills
  // admin-events är deployad med fälten.
  revenue_ore?: number
  revenue_net_ore?: number
}

// admin-event-tickets returnerar en rad per order för eventet (ordern
// "Arkiv för ordrar och event" 2026-10-12, DEL 2 - order-arkivering).
// Fristående typ, inte en utökning av något annat - orders är en egen
// tabell, inte en EventRow-variant.
export interface AdminOrderRow {
  id: string
  buyer_name: string
  buyer_email: string
  // Köparens uppgifter är gallrade (docs/gallring.md): namnet är 'Raderad',
  // adressen tom, och inget mejl kan skickas.
  buyer_erased?: boolean
  status: 'pending' | 'paid' | 'expired' | 'cancelled'
  created_at: string
  // Beräknat server-sidan (order_items-summan, med fallback till de
  // gamla förkundvagns-kolumnerna för äldre köp) - se admin-event-
  // tickets/index.ts.
  total_ore: number | null
  ticket_qty: number
  archived_at: string | null
  archived_by: string | null
  archived_reason: ArchivedReason | null
  // Villkorsspåret (ordern "Köpvillkor godkända, gå live" 2026-10-12) -
  // vilken version av köpvillkoren som gällde vid köpet, bestämt av
  // servern. Null för ordrar utan villkorskrav, eller gjorda innan
  // fältet fanns.
  terms_version: number | null
  // Orderpanelen (2026-11-30) - samma detaljfält som RecentOrderRow, så
  // Ordrar-fliken kan öppna OrderDetailPanel (se toOrderDetail i
  // AdminEventPage.tsx). stripe_url byggs server-side.
  paid_at: string | null
  confirmation_email_sent_at: string | null
  discount_amount_ore: number
  stripe_payment_intent_id: string | null
  stripe_url: string | null
  items: RecentOrderItem[]
  // Dela order (2026-12): satt när ordern brutits ut ur en annan order -
  // pekar på ursprungsordern (den med Stripe-betalningen).
  split_from_order_id: string | null
}

export interface TicketTypeRow {
  id: string
  event_id: string
  name: string
  price_ore: number
  vat_rate: number
  // sold_count är bara rapportering ("35 sålda Ordinarie") - ingen egen
  // kapacitetsspärr på biljettypen längre, se EventRow.capacity.
  sold_count: number
  sort_order: number
  created_at: string
}

export type TicketStatus = 'valid' | 'checked_in' | 'void'

export interface TicketRow {
  id: string
  order_id: string
  event_id: string
  ticket_type_id: string | null
  ticket_code: string
  holder_name: string | null
  status: TicketStatus
  checked_in_at: string | null
  checked_in_by: string | null
}

export type OrderStatus = 'pending' | 'paid' | 'expired' | 'cancelled'

// orders är numera en "header" - de faktiska raderna (biljettyp + antal)
// ligger i OrderItemRow. ticket_type_id/price_ore/vat_rate/qty finns kvar
// på OrderRow bara för historiska (förkundvagns-) ordrar - null på alla
// nya ordrar, använd inte dessa fält för nya köp, se total_ore + items.
export interface OrderRow {
  id: string
  event_id: string
  ticket_type_id: string | null
  buyer_name: string
  buyer_email: string
  qty: number | null
  status: OrderStatus
  created_at: string
  stripe_session_id: string | null
  expires_at: string | null
  paid_at: string | null
  price_ore: number | null
  vat_rate: number | null
  discount_code_id: string | null
  discount_amount_ore: number
  total_ore: number | null
}

export interface OrderItemRow {
  id: string
  order_id: string
  ticket_type_id: string
  qty: number
  unit_price_ore: number
  vat_rate: number
}

export type DiscountType = 'percent' | 'amount'

export interface DiscountCodeRow {
  id: string
  code: string
  discount_type: DiscountType
  value: number
  event_id: string | null
  max_uses: number | null
  used_count: number
  valid_from: string | null
  valid_until: string | null
  active: boolean
  created_at: string
  events?: { title: string } | { title: string }[] | null
}

// admin-recent-orders (Dashboard, "Senaste ordrar"): en rad per betald
// order, med event och orderrader inbäddade så detaljvyn inte behöver ett
// extra anrop.
export interface RecentOrderItem {
  name: string | null
  qty: number
  unit_price_ore: number
  vat_rate: number
}

export interface RecentOrderRow {
  id: string
  buyer_name: string
  buyer_email: string
  // Köparens uppgifter är gallrade (docs/gallring.md): namnet är 'Raderad',
  // adressen tom, och inget mejl kan skickas.
  buyer_erased?: boolean
  status: OrderStatus
  created_at: string
  paid_at: string | null
  total_ore: number | null
  ticket_qty: number
  discount_amount_ore: number
  confirmation_email_sent_at: string | null
  stripe_payment_intent_id: string | null
  stripe_url: string | null
  event: { id: string; title: string; starts_at: string | null; venue: string | null }
  items: RecentOrderItem[]
  // Satt bara för arkiverade ordrar - de syns i Dashboards sökläge och på
  // eventsidans Ordrar-flik ("Visa arkiverade ordrar"), aldrig i den
  // vanliga Senaste ordrar-listan.
  archived_at?: string | null
  archived_reason?: ArchivedReason | null
}

export interface RecentOrdersResponse {
  organizer_id: string
  // Söktermen i sökläge (?q=), annars null/saknas.
  query?: string | null
  page: number
  page_size: number
  total: number
  // Sökläge: fler träffar än servern returnerar (tak, se admin-recent-orders).
  truncated?: boolean
  orders: RecentOrderRow[]
}
