#!/usr/bin/env node
// Kategorilistan (Rideau 2.0, fas 3B): samma koder i databasens CHECK, i
// _shared/eventCategories.ts, i webbens formulär och i docs/APP_API.md.
// Dessutom reglerna för ort och för fälten i admin-anropen.
//
// Kör: node scripts/check-event-categories.mjs
import { readFileSync, readdirSync } from 'node:fs'
import { EVENT_CATEGORIES, categoryLabel } from '../supabase/functions/_shared/eventCategories.ts'
import { canonicalCity, citySuggestions, parseEventDetails } from '../supabase/functions/_shared/eventDetails.ts'

let failures = 0
const same = (actual, expected, label) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ` - fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`}`)
  if (!ok) failures++
}
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const codes = EVENT_CATEGORIES.map((c) => c.code)

// Den senaste migrationen som sätter regeln gäller.
const checks = readdirSync(new URL('../supabase/migrations', import.meta.url)).sort()
  .map((f) => read(`supabase/migrations/${f}`).match(/add constraint events_category_check\s+check \(category in \(([^)]*)\)\)/)?.[1]).filter(Boolean)
same([...checks.at(-1).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(), [...codes].sort(), 'databasens CHECK har samma koder som filen')
same(EVENT_CATEGORIES.map((c) => c.label), ['Dans', 'Teater', 'Musikal och show', 'Musik', 'Humor', 'Sport', 'Föreläsning och samtal', 'Övrigt'], 'namnen och ordningen är de beslutade')
same(new Set(codes).size, codes.length, 'inga dubbla koder')
same(codes.filter((c) => !read('docs/APP_API.md').includes(`\`${c}\``)), [], 'APP_API.md nämner alla koder')
const form = read('src/pages/admin/EventDetailsFields.tsx')
same([form.includes("_shared/eventCategories.ts'"), form.includes('EVENT_CATEGORIES.map('), codes.filter((c) => form.includes(`'${c}'`))], [true, true, []], 'webbens formulär använder samma fil, ingen egen lista')
same([categoryLabel('dance'), categoryLabel('opera'), categoryLabel(null)], ['Dans', null, null], 'namn för känd, okänd och saknad kategori')

// === Ort ===
same(canonicalCity('sollentuna', ['Nacka', 'Sollentuna']), 'Sollentuna', 'ort: befintlig stavning används')
same(canonicalCity('ÖREBRO', ['Örebro']), 'Örebro', 'ort: även med å, ä och ö')
same(canonicalCity('nacka', ['NACKA', 'Nacka', 'Nacka']), 'Nacka', 'ort: den vanligaste stavningen vinner')
same(canonicalCity('åre', []), 'Åre', 'ort: ny ort får stor första bokstav')
same(canonicalCity('Upplands Väsby', ['Upplands-Bro']), 'Upplands Väsby', 'ort: annan ort ändras inte')
same(citySuggestions(['Örebro', 'Nacka', 'nacka', 'Nacka', 'Åre']), ['Nacka', 'Åre', 'Örebro'], 'ort: förslag utan dubbletter, i svensk ordning')

// === Fälten i anropet ===
const details = (body) => { const r = parseEventDetails(body); return r.ok ? r.details : r.code }
same(details({}), {}, 'fält: det som inte skickas rörs inte')
same(details({ category: 'dance', city: '  Upplands   Väsby ', family_friendly: true }), { category: 'dance', city: 'Upplands Väsby', family_friendly: true }, 'fält: mellanslag städas')
same([details({ category: '' }), details({ category: null }), details({ city: '  ' }), details({ city: null })], [{ category: null }, { category: null }, { city: null }, { city: null }], 'fält: tomt blir null')
same([details({ category: 'opera' }), details({ category: 3 }), details({ category: 'Dans' })], Array(3).fill('CATEGORY_INVALID'), 'fält: okänd kategori nekas')
same([details({ city: 'x'.repeat(61) }), details({ city: 5 })], ['CITY_INVALID', 'CITY_INVALID'], 'fält: för lång ort och fel typ nekas')
same(details({ city: 'x'.repeat(60) }), { city: 'x'.repeat(60) }, 'fält: 60 tecken går')
same(details({ family_friendly: 'true' }), 'FAMILY_FRIENDLY_INVALID', 'fält: family_friendly måste vara true eller false')

console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
