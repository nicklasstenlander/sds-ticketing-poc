// scanner-connect
//
// Telefonen löser in arrangörens kod och får en egen nyckel (Rideau 2.0,
// fas 1). Publik (verify_jwt = false): koden ÄR behörigheten.
//
// POST { code, device_name }
// 200: { token, device_id, organizer: { name, slug }, date_from, date_to }
// 404 CODE_INVALID       okänd, avstängd eller för gammal kod (samma svar)
// 409 CODE_FULL          koden har nått sitt högsta antal telefoner
// 429 TOO_MANY_ATTEMPTS  10 misslyckade försök från samma IP på 15 minuter
//
// Nyckeln skickas bara i det här svaret; databasen har bara hashen. Spärr,
// kontroll och inlösen sker atomärt i redeem_scanner_invite().
// Kod, nyckel och IP-adress får aldrig loggas.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { clientIp } from '../_shared/clientIp.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import {
  generateDeviceToken,
  hashClientIp,
  hashDeviceToken,
  hashInviteCode,
  normalizeInviteCode,
} from '../_shared/scannerCodes.ts'

const MAX_DEVICE_NAME_LENGTH = 60

const DENIALS: Record<string, { status: number; error: string }> = {
  CODE_INVALID: { status: 404, error: 'Koden stämmer inte eller har slutat gälla. Be arrangören om en ny kod.' },
  CODE_FULL: { status: 409, error: 'Koden har redan använts av så många telefoner som den tillåter.' },
  TOO_MANY_ATTEMPTS: { status: 429, error: 'För många misslyckade försök. Vänta en kvart och försök igen.' },
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight
  if (req.method !== 'POST') return jsonResponse({ error: 'Metoden stöds inte.' }, 405)

  let body: { code?: unknown; device_name?: unknown } | null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }
  const code = typeof body?.code === 'string' ? normalizeInviteCode(body.code) : ''
  const deviceName = typeof body?.device_name === 'string' ? body.device_name.trim().slice(0, MAX_DEVICE_NAME_LENGTH) : ''
  if (!code) return jsonResponse({ error: 'code krävs.' }, 400)
  if (!deviceName) return jsonResponse({ error: 'device_name krävs.' }, 400)

  const ip = clientIp(req)
  // Utan adress finns inget att spärra på. En gemensam spärr för alla utan
  // adress vore värre: då kan en utomstående låsa ute varje telefon.
  if (!ip) console.error('scanner-connect: cf-connecting-ip saknas, ingen spärr för det här försöket')

  const secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const token = generateDeviceToken()
  const { data, error } = await createAdminClient().rpc('redeem_scanner_invite', {
    p_code_hash: await hashInviteCode(secret, code),
    p_token_hash: await hashDeviceToken(token),
    p_device_name: deviceName,
    p_ip_hash: ip ? await hashClientIp(secret, ip) : null,
  })
  if (error || !data) {
    console.error('scanner-connect: databasfel', error?.message ?? 'tomt svar')
    return jsonResponse({ error: 'Kunde inte ansluta just nu. Försök igen.' }, 500)
  }

  if (data.denied) {
    const denial = DENIALS[data.denied] ?? DENIALS.CODE_INVALID
    return jsonResponse({ error: denial.error, code: data.denied }, denial.status)
  }

  return jsonResponse({
    token,
    device_id: data.device_id,
    organizer: { name: data.organizer_name, slug: data.organizer_slug },
    date_from: data.date_from,
    date_to: data.date_to,
  })
})
