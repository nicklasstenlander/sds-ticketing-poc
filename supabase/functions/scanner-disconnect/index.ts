// scanner-disconnect
//
// Telefonen kopplar från sig själv (Rideau 2.0, fas 1). Autentiseras med
// telefonens egen nyckel och stänger av just den.
//
// POST (ingen kropp) -> 200 { disconnected: true }
// 401 KEY_REVOKED / KEY_EXPIRED / UNAUTHORIZED: nyckeln gäller redan inte,
// så appen kan rensa den på samma sätt som vid 200.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { resolveScanner, scannerCredentialKind } from '../_shared/scannerAuth.ts'

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight
  if (req.method !== 'POST') return jsonResponse({ error: 'Metoden stöds inte.' }, 405)

  // Den delade token hör inte till någon telefon och kan inte stängas här.
  if (scannerCredentialKind(req) === 'legacy') {
    return jsonResponse({ error: 'Ej behörig.', code: 'UNAUTHORIZED' }, 401)
  }
  const auth = await resolveScanner(req)
  if (!auth.ok) return auth.response
  if (auth.scanner.kind !== 'device') return jsonResponse({ error: 'Ej behörig.', code: 'UNAUTHORIZED' }, 401)

  const { error } = await createAdminClient()
    .from('scanner_devices')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', auth.scanner.deviceId)
    .is('revoked_at', null)
  if (error) {
    console.error('scanner-disconnect: databasfel', error.message)
    return jsonResponse({ error: 'Kunde inte koppla från just nu. Försök igen.' }, 500)
  }
  return jsonResponse({ disconnected: true })
})
