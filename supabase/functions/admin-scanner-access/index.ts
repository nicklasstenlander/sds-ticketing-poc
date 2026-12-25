// admin-scanner-access
//
// Arrangörens hantering av skannertelefoner (Rideau 2.0, fas 1).
//
// GET  -> { invites: [...], devices: [...] }
// POST { action: 'create', date_from, date_to | null, max_devices? }
//        -> 201 { invite, code: "ABCD-EFGH", url }   (koden visas bara här)
// POST { action: 'create_demo' }               -> 201, samma svar som create
//        Koden till Apples granskare: gäller tills vidare, kan lösas in i 60
//        dagar av upp till 50 telefoner. Bara plattformsadmin med en
//        demoarrangör vald, annars 403. Stängs av som alla andra koder.
// POST { action: 'revoke_device', device_id, also_invite? } -> { revoked: true }
//        also_invite: true stänger även av koden telefonen anslöt med
// POST { action: 'revoke_invite', invite_id }  -> { revoked: true }
// POST { action: 'revoke_all' }                -> { revoked: true }
//
// Att stänga av en kod påverkar inte telefoner som redan är anslutna, och
// att stänga av en telefon påverkar inte koden om inte also_invite skickas. En resurs som tillhör en
// annan arrangör ger 404, som i övriga admin-funktioner. Koden loggas aldrig.
import { instrumentEdgeFunctions } from '../_shared/sentry.ts'
import { handleOptions, jsonResponse } from '../_shared/cors.ts'
import { resolveOrganizer } from '../_shared/organizerAuth.ts'
import { denyUnlessDemoAdmin } from '../_shared/demoAccess.ts'
import { createAdminClient } from '../_shared/supabaseAdmin.ts'
import { toIso8601Seconds } from '../_shared/time.ts'
import { formatInviteCode, generateInviteCode, hashInviteCode } from '../_shared/scannerCodes.ts'
import { computeRedeemUntil, isKeyExpired, isValidDate, stockholmDate } from '../_shared/scannerRules.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_MAX_DEVICES = 5
const MAX_DEVICES_LIMIT = 50
const DEMO_REDEEM_MS = 60 * 24 * 3_600_000
// Avstängda och utgångna telefoner visas en tid, så att arrangören ser vad
// som hänt, men listan ska inte växa för alltid.
const ENDED_VISIBLE_MS = 30 * 24 * 3_600_000

const INVITE_COLUMNS = 'id, date_from, date_to, redeem_until, max_devices, created_at'

interface Body {
  action?: string
  date_from?: unknown
  date_to?: unknown
  max_devices?: unknown
  device_id?: unknown
  also_invite?: unknown
  invite_id?: unknown
}

await instrumentEdgeFunctions()

Deno.serve(async (req: Request) => {
  const preflight = handleOptions(req)
  if (preflight) return preflight

  const auth = await resolveOrganizer(req)
  if (!auth) return jsonResponse({ error: 'Ej behörig. Logga in i admin igen.' }, 401)
  const { organizerId, userId } = auth

  const supabase = createAdminClient()
  const now = new Date()

  if (req.method === 'GET') {
    const [invitesRes, devicesRes] = await Promise.all([
      supabase
        .from('scanner_invites')
        .select(INVITE_COLUMNS)
        .eq('organizer_id', organizerId)
        .is('revoked_at', null)
        .gt('redeem_until', now.toISOString())
        .order('created_at', { ascending: false }),
      supabase
        .from('scanner_devices')
        .select('id, invite_id, device_name, date_from, date_to, created_at, last_used_at, revoked_at')
        .eq('organizer_id', organizerId)
        .order('created_at', { ascending: false }),
    ])
    const error = invitesRes.error ?? devicesRes.error
    if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)

    const devices = (devicesRes.data ?? [])
      .map((d) => ({
        id: d.id,
        invite_id: d.invite_id,
        device_name: d.device_name,
        date_from: d.date_from,
        date_to: d.date_to,
        connected_at: toIso8601Seconds(d.created_at),
        last_used_at: toIso8601Seconds(d.last_used_at),
        revoked_at: toIso8601Seconds(d.revoked_at),
        status: d.revoked_at ? 'revoked' : isKeyExpired(d.date_to, now) ? 'expired' : 'active',
      }))
      .filter((d) => {
        if (d.status === 'active') return true
        const endedAt = Date.parse(d.revoked_at ?? `${d.date_to}T00:00:00Z`)
        return now.getTime() - endedAt < ENDED_VISIBLE_MS
      })

    return jsonResponse({
      invites: (invitesRes.data ?? []).map((invite) => ({
        ...presentInvite(invite),
        connected_devices: (devicesRes.data ?? []).filter((d) => d.invite_id === invite.id && !d.revoked_at).length,
      })),
      devices,
    })
  }

  if (req.method !== 'POST') return jsonResponse({ error: 'Metoden stöds inte.' }, 405)

  let body: Body | null
  try {
    body = await req.json()
  } catch {
    return jsonResponse({ error: 'Ogiltig JSON.' }, 400)
  }

  switch (body?.action) {
    case 'create': {
      const dateFrom = body.date_from
      const dateTo = body.date_to
      // date_to måste skickas uttryckligen: ett bortglömt fält ska inte
      // bli en nyckel som gäller tills vidare.
      if (!isValidDate(dateFrom) || (dateTo !== null && !isValidDate(dateTo))) {
        return jsonResponse({ error: 'Välj vilka dagar koden ska gälla.' }, 400)
      }
      if (dateTo !== null && dateTo < dateFrom) {
        return jsonResponse({ error: 'Slutdatumet kan inte vara före startdatumet.' }, 400)
      }
      if (dateTo !== null && dateTo < stockholmDate(now)) {
        return jsonResponse({ error: 'Datumen har redan passerat.' }, 400)
      }
      const maxDevices = body.max_devices ?? DEFAULT_MAX_DEVICES
      if (!Number.isInteger(maxDevices) || (maxDevices as number) < 1 || (maxDevices as number) > MAX_DEVICES_LIMIT) {
        return jsonResponse({ error: `Antal telefoner måste vara mellan 1 och ${MAX_DEVICES_LIMIT}.` }, 400)
      }
      return await createInvite({
        date_from: dateFrom,
        date_to: dateTo,
        redeem_until: computeRedeemUntil(dateTo, now).toISOString(),
        max_devices: maxDevices as number,
      })
    }

    case 'create_demo': {
      const denied = await denyUnlessDemoAdmin(supabase, auth)
      if (denied) return denied
      return await createInvite({
        date_from: stockholmDate(now),
        date_to: null,
        redeem_until: new Date(now.getTime() + DEMO_REDEEM_MS).toISOString(),
        max_devices: MAX_DEVICES_LIMIT,
      })
    }

    case 'revoke_device':
      if (body.also_invite === true && typeof body.device_id === 'string' && UUID_PATTERN.test(body.device_id)) {
        const { data: device, error } = await supabase
          .from('scanner_devices')
          .select('invite_id')
          .eq('id', body.device_id)
          .eq('organizer_id', organizerId)
          .maybeSingle()
        if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
        // Koden först: annars kan telefonen ansluta igen mellan de två stegen.
        if (device?.invite_id) {
          const res = await revokeOne('scanner_invites', device.invite_id, 'Koden hittades inte.')
          if (!res.ok) return res
        }
      }
      return await revokeOne('scanner_devices', body.device_id, 'Telefonen hittades inte.')

    case 'revoke_invite':
      return await revokeOne('scanner_invites', body.invite_id, 'Koden hittades inte.')

    case 'revoke_all': {
      // Koderna först: annars kan en telefon ansluta mellan de två stegen.
      for (const table of ['scanner_invites', 'scanner_devices'] as const) {
        const { error } = await supabase
          .from(table)
          .update({ revoked_at: now.toISOString() })
          .eq('organizer_id', organizerId)
          .is('revoked_at', null)
        if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
      }
      return jsonResponse({ revoked: true })
    }

    default:
      return jsonResponse({ error: 'Okänd åtgärd.' }, 400)
  }

  async function createInvite(fields: { date_from: string; date_to: string | null; redeem_until: string; max_devices: number }) {
    const frontendBaseUrl = (Deno.env.get('FRONTEND_BASE_URL') ?? '').replace(/\/+$/, '')
    if (!frontendBaseUrl) {
      return jsonResponse({ error: 'FRONTEND_BASE_URL är inte konfigurerad på servern.' }, 500)
    }

    const code = generateInviteCode()
    const { data: invite, error } = await supabase
      .from('scanner_invites')
      .insert({
        organizer_id: organizerId,
        code_hash: await hashInviteCode(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, code),
        created_by: userId,
        ...fields,
      })
      .select(INVITE_COLUMNS)
      .single()
    if (error) return jsonResponse({ error: `Kunde inte skapa koden: ${error.message}` }, 500)

    return jsonResponse(
      {
        invite: { ...presentInvite(invite), connected_devices: 0 },
        code: formatInviteCode(code),
        // Koden ligger efter #, så att den aldrig hamnar i en serverlogg.
        url: `${frontendBaseUrl}/app/skanner/#code=${code}`,
      },
      201,
    )
  }

  async function revokeOne(table: 'scanner_devices' | 'scanner_invites', id: unknown, notFound: string) {
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return jsonResponse({ error: notFound }, 404)
    const { data: row, error: readError } = await supabase
      .from(table)
      .select('id, revoked_at')
      .eq('id', id)
      .eq('organizer_id', organizerId)
      .maybeSingle()
    if (readError) return jsonResponse({ error: `Databasfel: ${readError.message}` }, 500)
    if (!row) return jsonResponse({ error: notFound }, 404)
    if (!row.revoked_at) {
      const { error } = await supabase.from(table).update({ revoked_at: now.toISOString() }).eq('id', row.id)
      if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
    }
    return jsonResponse({ revoked: true })
  }
})

function presentInvite(invite: {
  id: string
  date_from: string
  date_to: string | null
  redeem_until: string
  max_devices: number
  created_at: string
}) {
  return {
    id: invite.id,
    date_from: invite.date_from,
    date_to: invite.date_to,
    redeem_until: toIso8601Seconds(invite.redeem_until),
    max_devices: invite.max_devices,
    created_at: toIso8601Seconds(invite.created_at),
  }
}
