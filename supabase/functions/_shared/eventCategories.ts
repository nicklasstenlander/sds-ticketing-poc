// Evenemangens kategorier (Rideau 2.0, fas 3B): kod, svenskt namn och
// ordning i listor. Används av admin-funktionerna, app-events och webbens
// formulär. Koderna måste stämma med events_category_check i databasen,
// se 20261224075557_event_category_city.sql för hur en ny läggs till.
export const EVENT_CATEGORIES = [
  { code: 'dance', label: 'Dans' },
  { code: 'theatre', label: 'Teater' },
  { code: 'musical_show', label: 'Musikal och show' },
  { code: 'music', label: 'Musik' },
  { code: 'comedy', label: 'Humor' },
  { code: 'sport', label: 'Sport' },
  { code: 'talk', label: 'Föreläsning och samtal' },
  { code: 'other', label: 'Övrigt' },
]

export function categoryLabel(code: string | null | undefined): string | null {
  return EVENT_CATEGORIES.find((c) => c.code === code)?.label ?? null
}
