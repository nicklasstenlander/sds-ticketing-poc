// Länk till en betalning i Stripes dashboard, för admin-UI:ts orderpanel.
//
// Flyttad hit från admin-recent-orders så att admin-event-tickets (Ordrar-
// fliken på eventsidan) bygger EXAKT samma länk. För payment_mode='connect'
// ligger betalningen på arrangörens eget Stripe-konto (konto-prefix i
// URL:en), för 'direct' på plattformskontot. Test/live avgörs av
// STRIPE_SECRET_KEY.
//
// Ändras den här filen måste ALLA funktioner som importerar den deployas
// om (admin-recent-orders, admin-event-tickets) - Edge Functions delar
// inte _shared automatiskt.

export interface OrganizerStripeLinkFields {
  payment_mode: string | null
  stripe_account_id: string | null
}

/** Kontot betalningslänkarna ska peka på, eller null för plattformskontot. */
export function stripeAccountForLinks(organizer: OrganizerStripeLinkFields): string | null {
  return organizer.payment_mode === 'direct' ? null : organizer.stripe_account_id
}

export function stripePaymentUrl(paymentIntentId: string | null, stripeAccountId: string | null): string | null {
  if (!paymentIntentId) return null
  const isTest = (Deno.env.get('STRIPE_SECRET_KEY') ?? '').startsWith('sk_test')
  const accountPart = stripeAccountId ? `${stripeAccountId}/` : ''
  return `https://dashboard.stripe.com/${accountPart}${isTest ? 'test/' : ''}payments/${paymentIntentId}`
}
