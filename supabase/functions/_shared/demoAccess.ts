// Spärr för allt som gäller demon till Apples granskare (Rideau 2.0, fas 4):
// bara plattformsadmin, och bara när vald arrangör har is_demo. Kontrolleras
// här på servern; gränssnittet döljer bara det som ändå skulle nekas.
import { jsonResponse } from './cors.ts'
import type { OrganizerAuth } from './organizerAuth.ts'
import type { createAdminClient } from './supabaseAdmin.ts'

/** null = tillåtet, annars svaret som ska skickas. */
export async function denyUnlessDemoAdmin(
  supabase: ReturnType<typeof createAdminClient>,
  auth: OrganizerAuth,
): Promise<Response | null> {
  if (!auth.isPlatformAdmin) {
    return jsonResponse({ error: 'Bara plattformsadmin kan hantera demon.', code: 'PLATFORM_ADMIN_REQUIRED' }, 403)
  }
  const { data, error } = await supabase.from('organizers').select('is_demo').eq('id', auth.organizerId).maybeSingle()
  if (error) return jsonResponse({ error: `Databasfel: ${error.message}` }, 500)
  if (data?.is_demo !== true) {
    return jsonResponse({ error: 'Demon finns bara för demoarrangörer.', code: 'NOT_DEMO_ORGANIZER' }, 403)
  }
  return null
}
