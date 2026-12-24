#!/usr/bin/env node
// Kontraktstest för Rideau-appens API (Rideau 2.0, fas 2). Samma idé som
// check-public-embed-contract.ts: exempelfilerna ska ha exakt de nycklar
// och typer som scripts/app-contract.mjs beskriver och täcka alla lägen,
// och negativa kontroller visar att valideraren upptäcker avvikelser.
//
// Kör: node scripts/check-app-contract.mjs
import { readFileSync } from 'node:fs'
import { CREATE_ORDER_CODES, validateEventDetail, validateEventList, validateOrderStatus } from './app-contract.mjs'

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const events = JSON.parse(read('docs/app-events.example.json'))
const orders = JSON.parse(read('docs/order-status.example.json'))

// === Exemplen ===
ok(validateEventList(events.list).length === 0, 'app-events: listan', validateEventList(events.list))
for (const key of ['detail', 'detail_ended']) ok(validateEventDetail(events[key]).length === 0, `app-events: ${key}`, validateEventDetail(events[key]))
const { _comment, ...orderExamples } = orders
for (const [key, body] of Object.entries(orderExamples)) ok(validateOrderStatus(body).length === 0, `order-status: ${key}`, validateOrderStatus(body))

// === Alla lägen finns med ===
const covers = (label, actual, expected) => ok(expected.every((v) => actual.includes(v)), `exemplen täcker ${label}`, actual)
covers('alla sales_state', [...events.list.events, events.detail_ended.event].map((e) => e.sales_state), ['upcoming', 'open', 'sold_out', 'ended'])
covers('low_stock', events.list.events.map((e) => e.low_stock), [true, false])
const cities = new Set(events.list.events.map((e) => e.city)), categories = new Set(events.list.events.map((e) => e.category))
ok(cities.size >= 3 && cities.has(null) && categories.size >= 4 && categories.has(null), 'exemplen har tre kategorier, två orter och null')
ok(events.list.events.some((e) => e.category === null && e.city === null), 'exemplen har ett event utan kategori och ort')
covers('family_friendly', events.list.events.map((e) => e.family_friendly), [true, false])
ok(new Set(events.list.events.map((e) => e.organizer_slug)).size > 1, 'exemplen har flera arrangörer')
const orderList = Object.values(orderExamples), tickets = orderList.flatMap((o) => o.tickets ?? [])
covers('alla orderstatusar', orderList.map((o) => o.status), ['pending', 'paid', 'expired', 'cancelled'])
covers('biljettstatusar', tickets.map((t) => t.status), ['valid', 'checked_in'])
covers('is_free', tickets.map((t) => t.is_free), [true, false, null])
covers('inställt event', orderList.map((o) => o.event.status), ['published', 'cancelled'])
ok(orderList.some((o) => o.related_orders.length), 'exemplen har en utbruten order')

// === Valideraren upptäcker avvikelser ===
const broken = (validate, body, change) => {
  const copy = structuredClone(body)
  change(copy)
  return validate(copy).length > 0
}
const list = (change) => broken(validateEventList, events.list, change)
ok(list((b) => { b.events[0].capacity = 100 }), 'fångar läckt capacity')
ok(list((b) => { b.events[0].sold_count = 1 }), 'fångar läckt sold_count')
ok(list((b) => { delete b.events[0].low_stock }), 'fångar saknat fält')
ok(list((b) => { b.events[0].from_price_ore = '150' }), 'fångar pris som text')
ok(list((b) => { b.events[0].poster_landscape_url = 'https://annan.example/x.jpg' }), 'fångar affisch från annan adress')
ok(list((b) => { b.events[0].starts_at = '2027-01-16T13:00:00.000Z' }), 'fångar tid med millisekunder')
ok(list((b) => { b.events[2].low_stock = true }), 'fångar "få kvar" på slutsålt event')
ok(list((b) => { b.events[0].sales_state = 'ended' }), 'fångar passerat event i listan')
ok(list((b) => { b.events[0].category = 'opera' }), 'fångar okänd kategori')
ok(list((b) => { b.events[0].category_label = 'Teater' }), 'fångar fel kategorinamn')
ok(list((b) => { b.events[0].category_label = null }), 'fångar kategori utan namn')
ok(list((b) => { b.events[0].city = ' Sollentuna' }), 'fångar ort med mellanslag')
ok(list((b) => { delete b.events[0].family_friendly }), 'fångar saknad family_friendly')
ok(broken(validateEventDetail, events.detail, (b) => { b.event.ticket_types[0].sold_count = 3 }), 'fångar extra fält på biljettyp')
const order = (change) => broken(validateOrderStatus, orders.paid, change)
ok(order((b) => { b.buyer_email = 'x' }), 'fångar läckt e-post')
ok(order((b) => { b.tickets[0].holder_name = 'x' }), 'fångar läckt namn')
ok(order((b) => { b.tickets[0].status = 'void' }), 'fångar makulerad biljett')
ok(order((b) => { b.status = 'cancelled' }), 'fångar biljetter på återbetald order')
ok(order((b) => { b.ticket_count = 9 }), 'fångar fel antal')
ok(order((b) => { delete b.related_orders }), 'fångar saknad related_orders')

// === create-order: alla koder är dokumenterade, och varje fel har en ===
const source = read('supabase/functions/create-order/index.ts'), docs = read('docs/APP_API.md')
const used = [...new Set([...source.matchAll(/code: '([A-Z_]+)'/g)].map((m) => m[1]))]
ok(used.every((c) => CREATE_ORDER_CODES.includes(c)), 'create-order: inga koder utanför listan', used.filter((c) => !CREATE_ORDER_CODES.includes(c)))
ok(CREATE_ORDER_CODES.every((c) => docs.includes(`\`${c}\``)), 'APP_API.md beskriver alla koder', CREATE_ORDER_CODES.filter((c) => !docs.includes(`\`${c}\``)))

// === Länkarna ===
const aasa = JSON.parse(read('public/.well-known/apple-app-site-association'))
ok(JSON.stringify(aasa.applinks.details[0].appIDs) === '["88HWZGF4LP.se.sollentunadans.Rideau"]', 'app-länkar: rätt app-id')
ok(aasa.applinks.details[0].components.every((c) => c['/'].startsWith('/app/')), 'app-länkar: bara /app/, aldrig köpsidan')

console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
