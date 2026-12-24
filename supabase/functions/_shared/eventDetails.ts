// Kategori, ort och "Passar barn" (Rideau 2.0, fas 3B). Gemensam kontroll
// för admin-create-event och admin-update-event.
import type { createAdminClient } from './supabaseAdmin.ts'
import { categoryLabel } from './eventCategories.ts'

export const MAX_CITY_LENGTH = 60

export interface EventDetailsInput {
  category?: unknown
  city?: unknown
  family_friendly?: unknown
}

export interface EventDetails {
  category?: string | null
  city?: string | null
  family_friendly?: boolean
}

export type EventDetailsResult = { ok: true; details: EventDetails } | { ok: false; error: string; code: string }

/** Bara fält som finns i anropet kommer med. Tom text betyder null. */
export function parseEventDetails(body: EventDetailsInput): EventDetailsResult {
  const details: EventDetails = {}
  if (body.category !== undefined) {
    const category = body.category === '' ? null : body.category
    if (category !== null && (typeof category !== 'string' || !categoryLabel(category))) {
      return { ok: false, error: 'Okänd kategori. Välj en kategori i listan.', code: 'CATEGORY_INVALID' }
    }
    details.category = category
  }
  if (body.city !== undefined) {
    if (body.city !== null && typeof body.city !== 'string') {
      return { ok: false, error: 'Orten måste vara text.', code: 'CITY_INVALID' }
    }
    const city = (body.city ?? '').trim().replace(/\s+/g, ' ')
    if ([...city].length > MAX_CITY_LENGTH) {
      return { ok: false, error: `Orten får vara högst ${MAX_CITY_LENGTH} tecken.`, code: 'CITY_INVALID' }
    }
    details.city = city || null
  }
  if (body.family_friendly !== undefined) {
    if (typeof body.family_friendly !== 'boolean') {
      return { ok: false, error: 'family_friendly måste vara true eller false.', code: 'FAMILY_FRIENDLY_INVALID' }
    }
    details.family_friendly = body.family_friendly
  }
  return { ok: true, details }
}

/** Den vanligaste stavningen av orten bland `known` (en post per event).
 * Finns orten inte sedan tidigare får den stor första bokstav. */
export function canonicalCity(city: string, known: string[]): string {
  const key = city.toLocaleLowerCase('sv')
  const counts = new Map<string, number>()
  for (const k of known) if (k.toLocaleLowerCase('sv') === key) counts.set(k, (counts.get(k) ?? 0) + 1)
  if (counts.size === 0) return city.charAt(0).toLocaleUpperCase('sv') + city.slice(1)
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]
}

/** Orter för förslag, en per stavning som canonicalCity väljer. */
export function citySuggestions(known: string[]): string[] {
  return [...new Set(known.map((c) => canonicalCity(c, known)))].sort((a, b) => a.localeCompare(b, 'sv'))
}

/** Orterna på arrangörens egna event och på andra arrangörers publicerade.
 * Andras utkast och demoevent tas inte med. `exceptEventId` är eventet som
 * redigeras, så att en felstavad ort går att rätta. */
export async function fetchKnownCities(
  supabase: ReturnType<typeof createAdminClient>,
  organizerId: string,
  exceptEventId?: string,
): Promise<{ cities: string[]; error: string | null }> {
  const { data, error } = await supabase
    .from('events')
    .select('id, city, organizer_id, organizers!inner(is_demo)')
    .not('city', 'is', null)
    .or(`organizer_id.eq.${organizerId},and(status.eq.published,archived_at.is.null)`)
    .order('created_at', { ascending: false })
    .limit(1000)
  if (error) return { cities: [], error: error.message }
  const cities: string[] = []
  for (const row of data ?? []) {
    const organizer = Array.isArray(row.organizers) ? row.organizers[0] : row.organizers
    if (row.id === exceptEventId || (organizer?.is_demo && row.organizer_id !== organizerId)) continue
    cities.push(row.city as string)
  }
  return { cities, error: null }
}
