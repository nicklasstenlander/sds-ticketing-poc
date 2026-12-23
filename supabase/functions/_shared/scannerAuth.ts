// Gemensam behörighetskontroll för skannern: list-events, scan-ticket,
// admit-group och scanner-disconnect (Rideau 2.0).
//
// Varje telefon har en egen nyckel (scanner_devices). Den gäller bara en
// arrangör och de datum arrangören valt. Den tidigare delade token för alla
// telefoner är borttagen (fas 3, 2026-12-23).
import { jsonResponse } from './cors.ts'
import { bearerTokenFrom } from './adminToken.ts'
import { createAdminClient } from './supabaseAdmin.ts'
import { hashDeviceToken, isDeviceToken } from './scannerCodes.ts'
import { isKeyExpired } from './scannerRules.ts'

export interface Scanner {
  organizerId: string
  organizerName: string
  deviceId: string
  dateFrom: string
  dateTo: string | null
  isDemo: boolean
}

export type ScannerResult = { ok: true; scanner: Scanner } | { ok: false; response: Response }

const LAST_USED_INTERVAL_MS = 5 * 60 * 1000

const DENIALS = {
  UNAUTHORIZED: 'Ej behörig.',
  KEY_REVOKED: 'Telefonens anslutning är avstängd. Be arrangören om en ny kod.',
  KEY_EXPIRED: 'Telefonens anslutning har gått ut. Be arrangören om en ny kod.',
} as const

function deny(code: keyof typeof DENIALS): ScannerResult {
  return { ok: false, response: jsonResponse({ error: DENIALS[code], code }, 401) }
}

/** Telefonens nyckel ur anropet, utan databasanrop. null = inget som ser ut
 * som en nyckel; neka direkt i stället för att starta några uppslag. */
export function scannerKeyFrom(req: Request): string | null {
  const token = bearerTokenFrom(req)
  return token && isDeviceToken(token) ? token : null
}

export function eventNotAllowedResponse(): Response {
  return jsonResponse(
    { error: 'Telefonen har inte behörighet till den föreställningen.', code: 'EVENT_NOT_ALLOWED' },
    403,
  )
}

export async function resolveScanner(req: Request): Promise<ScannerResult> {
  const key = scannerKeyFrom(req)
  if (!key) return deny('UNAUTHORIZED')

  const supabase = createAdminClient()
  const { data, error } = await supabase
    .from('scanner_devices')
    .select('id, organizer_id, date_from, date_to, last_used_at, revoked_at, organizers(name, is_demo)')
    .eq('token_hash', await hashDeviceToken(key))
    .maybeSingle()

  // Ett databasfel får inte se ut som en ogiltig nyckel - då skulle appen
  // kasta en anslutning som fungerar.
  if (error) {
    console.error('scanner-auth: kunde inte slå upp nyckeln', error.message)
    return { ok: false, response: jsonResponse({ error: 'Kunde inte kontrollera anslutningen. Försök igen.' }, 500) }
  }
  if (!data) return deny('UNAUTHORIZED')
  if (data.revoked_at) return deny('KEY_REVOKED')

  const now = new Date()
  if (isKeyExpired(data.date_to, now)) return deny('KEY_EXPIRED')

  if (!data.last_used_at || now.getTime() - Date.parse(data.last_used_at) > LAST_USED_INTERVAL_MS) {
    runInBackground(
      supabase
        .from('scanner_devices')
        .update({ last_used_at: now.toISOString() })
        .eq('id', data.id)
        .then(({ error: updateError }) => {
          if (updateError) console.error('scanner-auth: kunde inte uppdatera last_used_at', updateError.message)
        }),
    )
  }

  const organizer = (Array.isArray(data.organizers) ? data.organizers[0] : data.organizers) as
    | { name: string; is_demo: boolean }
    | null
  return {
    ok: true,
    scanner: {
      organizerId: data.organizer_id,
      organizerName: organizer?.name ?? '',
      deviceId: data.id,
      dateFrom: data.date_from,
      dateTo: data.date_to,
      isDemo: organizer?.is_demo ?? false,
    },
  }
}

/** Låter arbetet bli klart utan att svaret väntar på det. */
function runInBackground(work: PromiseLike<unknown>): void {
  const pending = Promise.resolve(work).catch(() => undefined)
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime
  runtime?.waitUntil?.(pending)
}
