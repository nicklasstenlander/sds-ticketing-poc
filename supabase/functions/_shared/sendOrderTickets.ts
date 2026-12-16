// sendOrderTickets
//
// Skickar orderns bekräftelsemejl (biljetter + kvitto + PDF) med samma
// mall och samma attemptConfirmationEmail som stripe-webhook,
// admin-resend-tickets och admin-move-order. Används av admin-split-order
// (2026-12), som behöver skicka två ordrar efter en delning.
//
// Biljetternas QR-filer ligger på qr/<order_id>/<ticket_id>.png. En
// biljett som just brutits ut till en ny order har sin fil kvar under den
// GAMLA ordern - saknas filen under den nya genereras den, precis som
// admin-resend-tickets gör (STEG 2 tillägg D).
//
// force=true: ett medvetet admin-utskick ska gå iväg även om ordern
// mejlats förut. Kastar vid fel - anroparen avgör hur det rapporteras.
import type { createAdminClient } from './supabaseAdmin.ts'
import { attemptConfirmationEmail } from './attemptConfirmationEmail.ts'
// @deno-types="npm:@types/qrcode@1"
import QRCode from 'npm:qrcode@1.5.3'

function single<T>(rel: T | T[] | null): T | null {
  if (Array.isArray(rel)) return rel[0] ?? null
  return rel
}

export async function sendOrderTickets(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
): Promise<boolean> {
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('id, buyer_name, buyer_email, paid_at, total_ore, events!inner(organizer_id, title, venue, starts_at)')
    .eq('id', orderId)
    .single()
  if (orderError || !order) throw new Error(orderError?.message ?? 'ordern saknas')
  const event = single(order.events)
  if (!event) throw new Error('eventet saknas')

  const [{ data: organizerRow }, { data: orderItems, error: itemsError }, { data: tickets, error: ticketsError }] =
    await Promise.all([
      supabase.from('organizers').select('legal_name, org_number, terms_url').eq('id', event.organizer_id).maybeSingle(),
      supabase.from('order_items').select('ticket_type_id, qty, unit_price_ore, vat_rate, ticket_types(name)').eq('order_id', orderId),
      // Makulerade biljetter skickas aldrig ut igen.
      supabase.from('tickets').select('id, ticket_code, ticket_type_id').eq('order_id', orderId).neq('status', 'void'),
    ])
  if (itemsError || !orderItems) throw new Error(itemsError?.message ?? 'orderrader saknas')
  if (ticketsError || !tickets || tickets.length === 0) throw new Error(ticketsError?.message ?? 'biljetter saknas')

  const { data: existingFiles, error: listError } = await supabase.storage.from('qr').list(orderId)
  if (listError) throw new Error(`QR-lagringen: ${listError.message}`)
  const existingNames = new Set((existingFiles ?? []).map((f) => f.name))

  const typeNameById = new Map(orderItems.map((item) => [item.ticket_type_id, single(item.ticket_types)?.name ?? null]))

  const ticketsWithQr: { ticket_code: string; qrUrl: string; typeName: string | null }[] = []
  for (const ticket of tickets) {
    const path = `${orderId}/${ticket.id}.png`
    if (!existingNames.has(`${ticket.id}.png`)) {
      const png: Uint8Array = await QRCode.toBuffer(ticket.ticket_code, {
        type: 'png',
        margin: 2,
        width: 320,
        errorCorrectionLevel: 'M',
      })
      const { error } = await supabase.storage.from('qr').upload(path, png, { contentType: 'image/png', upsert: true })
      if (error) throw new Error(`QR-uppladdning misslyckades: ${error.message}`)
    }
    ticketsWithQr.push({
      ticket_code: ticket.ticket_code,
      qrUrl: supabase.storage.from('qr').getPublicUrl(path).data.publicUrl,
      typeName: typeNameById.get(ticket.ticket_type_id) ?? null,
    })
  }

  const result = await attemptConfirmationEmail({
    supabase,
    orderId,
    paymentIntentId: null,
    paidAt: order.paid_at as string,
    buyerName: order.buyer_name,
    buyerEmail: order.buyer_email,
    totalOre: order.total_ore,
    eventTitle: event.title,
    eventVenue: event.venue,
    eventStartsAt: event.starts_at as string,
    organizerLegalName: organizerRow?.legal_name ?? null,
    organizerOrgNumber: organizerRow?.org_number ?? null,
    organizerTermsUrl: organizerRow?.terms_url ?? null,
    orderItems: orderItems.map((item) => ({
      typeName: single(item.ticket_types)?.name ?? null,
      qty: item.qty,
      unitPriceOre: item.unit_price_ore,
      vatRate: item.vat_rate,
    })),
    ticketsWithQr,
    force: true,
  })
  return result.sent
}
