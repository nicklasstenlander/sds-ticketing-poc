// Svarsadress (reply_to) för mejl till köpare och väntelista: arrangörens
// contact_email, annars SUPPORT_REPLY_TO_EMAIL. Saknas båda, eller är de
// ogiltiga, blir den null och mejlet skickas utan reply_to. Ett fel i
// svarsadressen får aldrig stoppa ett biljettmejl.
import type { createAdminClient } from './supabaseAdmin.ts'

// Strikt med flit: en enda adress och bara ASCII, så att Resend inte
// avvisar hela mejlet för svarsadressens skull.
const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i

/** "Namn <adress@exempel.se>" eller "adress@exempel.se" -> den rena
 * adressen, eller null om den saknas eller är ogiltig. */
export function cleanEmailAddress(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const address = (value.match(/<([^<>]+)>/)?.[1] ?? value).trim()
  if (address.length > 254 || address.includes('..')) return null
  return EMAIL_PATTERN.test(address) ? address : null
}

export function resolveReplyTo(organizerContactEmail: string | null | undefined): string | null {
  return cleanEmailAddress(organizerContactEmail) ?? cleanEmailAddress(Deno.env.get('SUPPORT_REPLY_TO_EMAIL'))
}

/** Arrangörens contact_email via ordern. Null vid alla fel. */
export async function fetchOrganizerContactEmail(
  supabase: ReturnType<typeof createAdminClient>,
  orderId: string,
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('events(organizers(contact_email))')
      .eq('id', orderId)
      .abortSignal(AbortSignal.timeout(3000))
      .maybeSingle()
    if (error) {
      console.error('Kunde inte läsa arrangörens svarsadress', orderId, error.code)
      return null
    }
    const row = data as unknown as { events: { organizers: { contact_email: string | null } | null } | null } | null
    return row?.events?.organizers?.contact_email ?? null
  } catch {
    console.error('Kunde inte läsa arrangörens svarsadress', orderId)
    return null
  }
}

/** Skickar med reply_to. Avvisar Resend innehållet (422) görs ett nytt
 * försök utan reply_to, om det var svarsadressen som var felet. */
export async function sendWithReplyTo(
  replyTo: string | null,
  send: (replyToField: { reply_to?: string }) => Promise<Response>,
): Promise<Response> {
  if (!replyTo) return await send({})
  const response = await send({ reply_to: replyTo })
  if (response.status !== 422) return response
  await response.body?.cancel()
  console.warn('Resend avvisade mejlet (422) - försöker en gång till utan svarsadress.')
  return await send({})
}
