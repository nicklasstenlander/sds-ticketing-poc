#!/usr/bin/env node
// Tester för 'ended'-läget (föreställningen har börjat): backend- och
// frontend-implementationen av computeSalesState ska ge samma svar, och
// 'ended' går före 'sold_out' och 'upcoming'. Scenariot är helgen 5-6 dec 2026.
//
// Kör: node scripts/check-event-ended.test.mjs  (Node 22.18+, typborttagning)
import { readFileSync } from 'node:fs'
import { computeSalesState as backend } from '../supabase/functions/_shared/salesState.ts'
import { computeSalesState as frontend } from '../src/lib/salesState.ts'

let failures = 0
function eq(actual, expected, label) {
  const ok = actual === expected
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} - fick ${actual}, väntade ${expected}`)
  if (!ok) failures++
}

// Stockholm vintertid = UTC+1
const at = (iso) => `${iso}:00+01:00`
const lordag = ['2026-12-05T10:00', '2026-12-05T13:00', '2026-12-05T16:00'].map(at)
const sondag = { s1030: at('2026-12-06T10:30'), s1300: at('2026-12-06T13:00'), s1430: at('2026-12-06T14:30') }
const now = new Date(at('2026-12-06T11:00')) // söndag 11:00, efter 10:30-föreställningen

for (const [name, fn] of [['backend', backend], ['frontend', frontend]]) {
  const st = (startsAt, extra = {}) =>
    fn({ salesOpenAt: null, startsAt, soldCount: 0, capacity: 100, now, ...extra })
  lordag.forEach((t) => eq(st(t), 'ended', `${name}: lördag ${t} har ägt rum`))
  eq(st(sondag.s1030), 'ended', `${name}: söndag 10:30 har ägt rum`)
  eq(st(sondag.s1300), 'open', `${name}: söndag 13:00 är fortfarande till salu`)
  eq(st(sondag.s1430), 'open', `${name}: söndag 14:30 är fortfarande till salu`)
  eq(st(sondag.s1300, { soldCount: 100 }), 'sold_out', `${name}: kommande + slutsålt = sold_out`)
  eq(st(sondag.s1030, { soldCount: 100 }), 'ended', `${name}: ended går före sold_out`)
  eq(st(sondag.s1030, { salesOpenAt: at('2026-12-20T10:00') }), 'ended', `${name}: ended går före upcoming`)
  eq(st(sondag.s1300, { salesOpenAt: at('2026-12-20T10:00') }), 'upcoming', `${name}: upcoming oförändrat`)
  eq(st(null), 'open', `${name}: inget datum -> ingen ended`)
  eq(fn({ salesOpenAt: null, soldCount: 0, capacity: 100, now }), 'open', `${name}: utan startsAt -> oförändrat beteende`)
  eq(st(sondag.s1030, { now: new Date(at('2026-12-06T10:30')) }), 'ended', `${name}: starts_at == now räknas som ended`)
}

// create-order: kontrollen finns, med rätt kod/text, och ligger före reservation och Stripe.
const src = readFileSync(new URL('../supabase/functions/create-order/index.ts', import.meta.url), 'utf8')
const guard = src.indexOf("code: 'EVENT_ENDED'")
eq(guard > 0, true, 'create-order har EVENT_ENDED-spärren')
eq(src.includes('Den här föreställningen har redan ägt rum.'), true, 'create-order har rätt text')
eq(src.includes('status: 409') || /EVENT_ENDED' \},\s*409/.test(src), true, 'create-order svarar 409')
eq(guard > src.indexOf("code: 'SALES_NOT_OPEN'"), true, 'spärren ligger efter sales_open_at-kontrollen')
for (const marker of ['reserve_shared_capacity', 'stripe', 'Stripe(']) {
  const i = src.indexOf(marker, src.indexOf("const supabase = createAdminClient()"))
  eq(i === -1 || guard < i, true, `spärren ligger före "${marker}"`)
}

if (failures) {
  console.log(`\n${failures} test(er) misslyckades`)
  process.exit(1)
}
console.log('\nAlla tester gick igenom')
