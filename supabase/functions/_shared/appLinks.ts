// Länken som öppnar en order i Rideau-appen. Utan appen skickar den
// statiska sidan public/app/biljett/ vidare till bekräftelsesidan.
// Order-id:t ligger efter # så att det aldrig hamnar i en serverlogg.

/** null när APP_LINKS_ENABLED inte är exakt "true". Avstängd tills appen
 * finns i App Store. */
export function appTicketUrl(orderId: string): string | null {
  if (Deno.env.get('APP_LINKS_ENABLED') !== 'true') return null
  const base = (Deno.env.get('FRONTEND_BASE_URL') ?? '').replace(/\/+$/, '')
  return base ? `${base}/app/biljett/#order=${orderId}` : null
}
