// Ordrar där gallringen (purge_personal_data, docs/gallring.md) har ersatt
// köparens namn och e-post: orders.buyer_erased_at är satt. Inga mejl får
// gå till köparen, och adressen i databasen finns inte på riktigt.
import { jsonResponse } from './cors.ts'

/** 409 när admin försöker göra något som skickar mejl till köparen. */
export function buyerErasedResponse(consequence: string): Response {
  return jsonResponse({ error: `Köparens uppgifter är raderade. ${consequence}`, code: 'buyer_erased' }, 409)
}

/** Köparfälten i svaren till admin. Namnet är redan 'Raderad' i databasen;
 * den påhittade adressen visas aldrig. */
export function presentBuyer(order: { buyer_name: string; buyer_email: string; buyer_erased_at: string | null }) {
  const erased = Boolean(order.buyer_erased_at)
  return { buyer_name: order.buyer_name, buyer_email: erased ? '' : order.buyer_email, buyer_erased: erased }
}
