// admit-group ("Släpp in hela gruppen", 2026-12-07)
//
// Anropas av iOS-skannerappen ("Insläpp") när personalen trycker på
// "Släpp in hela gruppen (N)" efter en lyckad skanning. Samma bearer-token
// som scan-ticket (SCANNER_BEARER_TOKEN).
//
// Request:  { ticket_code: string, device?: string, event_id: string }
// Svar 200: { admitted: number, group_size: number, checked_in_total: number }
//   admitted         = hur många biljetter som checkades in av DET HÄR anropet
//   group_size       = ordens biljetter på eventet som inte är void
//   checked_in_total = hur många av dem som nu är incheckade
// Nekas (404/409) med { error, code } om: koden är okänd (TICKET_NOT_FOUND),
// event_id inte stämmer (WRONG_EVENT), eventet/ordern är arkiverad
// (ARCHIVED), eventet är inställt (EVENT_CANCELLED), ordern är avbokad
// (ORDER_CANCELLED), den skannade biljetten är makulerad (TICKET_VOID) eller
// den skannade biljetten inte själv är incheckad (NOT_CHECKED_IN).
//
// Allt avgörs och skrivs atomärt i databasfunktionen admit_group() - den
// här funktionen autentiserar, validerar indata och översätter svaret. Se
// migrationen 20261207124330_admit_group.sql för reglerna (void, redan
// incheckade och andra event rörs aldrig) och för loggningen i
// ticket_scans (result 'group_ok', via_ticket_id).
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { bearerTokenFrom, timingSafeEqual } from '../_shared/adminToken.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { denialResponse } from './denials.ts'

interface AdmitGroupBody {
  ticket_code?: string
  device?: string
  event_id?: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Metoden stöds inte.' }, 405)
  }

  const scannerToken = Deno.env.get('SCANNER_BEARER_TOKEN')
  if (!scannerToken) {
    return jsonResponse({ error: 'SCANNER_BEARER_TOKEN är inte konfigurerad på servern.' }, 500)
  }

  const token = bearerTokenFrom(req)
  if (!token || !timingSafeEqual(token, scannerToken)) {
    return jsonResponse({ error: 'Ej behörig.' }, 401)
  }

  let body: AdmitGroupBody
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }

  const ticketCode = (body.ticket_code ?? '').trim().toUpperCase()
  const device = (body.device ?? 'okänd enhet').trim()
  const eventId = (body.event_id ?? '').trim()

  if (!ticketCode) return jsonResponse({ error: 'ticket_code krävs.' }, 400)
  // event_id är OBLIGATORISKT här (till skillnad från scan-ticket): en
  // gruppincheckning ska aldrig kunna ske mot "något" event.
  if (!eventId || !UUID_PATTERN.test(eventId)) {
    return jsonResponse({ error: 'event_id krävs och måste vara ett giltigt UUID.' }, 400)
  }

  const supabase = createAdminClient()
  const { data, error } = await supabase.rpc('admit_group', {
    p_ticket_code: ticketCode,
    p_device: device,
    p_event_id: eventId,
  })

  if (error) {
    return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
  }

  const result = data as
    | { denied: string }
    | { admitted: number; group_size: number; checked_in_total: number }
    | null

  if (!result) {
    return jsonResponse({ error: 'Tomt svar från databasen.' }, 500)
  }
  if ('denied' in result) {
    const denial = denialResponse(result.denied)
    return jsonResponse(denial.body, denial.status)
  }

  return jsonResponse(
    {
      admitted: result.admitted,
      group_size: result.group_size,
      checked_in_total: result.checked_in_total,
    },
    200,
  )
})
