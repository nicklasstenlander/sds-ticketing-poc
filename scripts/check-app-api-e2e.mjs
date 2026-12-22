#!/usr/bin/env node
// Publikt API för Rideau-appen (Rideau 2.0, fas 2), ordern 2.5: kör
// app-events, order-status, create-order, public-events och stripe-webhook
// mot en riktig Postgres + PostgREST. Jämför med webbens egna regler och
// med koden före fas 2, och gör ett helt webbköp i webbläsare med en
// påhittad Stripe-kassa. Rör aldrig produktionen.
//
// Kräver samma som scripts/edge-harness.mjs:
//   npm i --no-save pg@8 deno@2 && node scripts/check-app-api-e2e.mjs
// BASELINE = jämförelseversionen (standard 9dc6e59, main före fas 2).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { CREATE_ORDER_CODES, validateCreateOrder, validateError, validateEventDetail, validateEventList, validateOrderStatus } from './app-contract.mjs'
import { repo, sleep, startHarness } from './edge-harness.mjs'
import { computeSalesState } from '../src/lib/salesState.ts'
import { isLowStock } from '../supabase/functions/_shared/lowStock.ts'

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const WEB_PORT = 56990
const h = await startHarness({
  name: 'app-e2e',
  portBase: 56432,
  baseline: process.env.BASELINE ?? '9dc6e59',
  functions: ['app-events', 'order-status', 'create-order', 'public-events', 'public-fee-config', 'stripe-webhook'],
  oldFunctions: ['order-status', 'create-order'],
  env: { STRIPE_SECRET_KEY: 'sk_test_pahittad', STRIPE_WEBHOOK_SECRET: 'whsec_pahittad', RESEND_API_KEY: '', PLATFORM_FEE_MODE: 'flat_per_ticket', PLATFORM_FEE_FLAT_ORE: '700' },
  imports: { 'npm:stripe@17': pathToFileURL(join(repo, 'scripts/fixtures/stripe-mock.mjs')).href },
})
const { q, call, jwt } = h
let vite, browser, page
const pageErrors = []

try {
  // === Testdata ===
  const HOUR = 3_600_000, DAY = 24 * HOUR
  const inFuture = (ms) => new Date(Math.floor((Date.now() + ms) / 1000) * 1000).toISOString()
  const mkOrg = async (slug, extra = {}) => {
    const o = { is_demo: false, active: true, payment_mode: 'connect', terms_url: null, legal_name: null, org_number: null, ...extra }
    return (await q(`insert into organizers(name,slug,is_demo,active,payment_mode,terms_url,legal_name,org_number,stripe_account_id,stripe_onboarding_complete)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [`Org ${slug}`, slug, o.is_demo, o.active, o.payment_mode, o.terms_url, o.legal_name, o.org_number, o.stripe ?? 'acct_test', o.onboarded ?? true]))[0].id
  }
  const A = await mkOrg('org-a', { payment_mode: 'direct', terms_url: 'https://example.se/villkor', legal_name: 'Org A AB', org_number: '556000-0000' })
  const B = await mkOrg('org-b'), DEMO = await mkOrg('org-demo', { is_demo: true }), OFF = await mkOrg('org-off', { active: false })
  const UNPAID = await mkOrg('org-ej-ansluten', { onboarded: false })
  const POSTER = 'https://oyqgxnmwojjjpoubdlfa.supabase.co/storage/v1/object/public/posters/x.webp'
  const mkEvent = async (org, slug, extra = {}) => {
    const e = { starts_at: inFuture(10 * DAY), status: 'published', capacity: 100, sold_count: 0, sales_open_at: null, archived_at: null, title: slug, types: [['Vuxen', 15000], ['Barn', 0], ['Student', 9000]], landscape: null, ...extra }
    const id = (await q(`insert into events(slug,title,venue,description,starts_at,status,capacity,sold_count,sales_open_at,archived_at,organizer_id,poster_landscape_url)
      values ($1,$2,'Aulan','Beskrivning',$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [slug, e.title, e.starts_at, e.status, e.capacity, e.sold_count, e.sales_open_at, e.archived_at, org, e.landscape]))[0].id
    const types = {}
    // Skapas i omvänd ordning, så att sort_order måste användas.
    for (const [i, [name, price]] of [...e.types.entries()].reverse()) {
      types[name] = (await q(`insert into ticket_types(event_id,name,price_ore,vat_rate,sort_order) values ($1,$2,$3,6,$4) returning id`, [id, name, price, i]))[0].id
    }
    return { id, slug, types }
  }
  const evA = await mkEvent(A, 'a-oppen', { landscape: POSTER })
  const evB = await mkEvent(B, 'b-oppen', { starts_at: inFuture(5 * DAY), landscape: 'https://evil.example.com/x.jpg' })
  const evFew = await mkEvent(A, 'a-fa-kvar', { sold_count: 75, title: 'a-oppen' })
  const evSold = await mkEvent(B, 'b-slutsald', { capacity: 10, sold_count: 10 })
  const evSoon = await mkEvent(A, 'a-slapps-snart', { sales_open_at: inFuture(DAY), sold_count: 80 })
  await mkEvent(B, 'b-bara-gratis', { types: [['Fri entré', 0]] })
  await mkEvent(B, 'b-utan-typer', { types: [], sold_count: 90 })
  await mkEvent(DEMO, 'demo-event')
  const ended = await mkEvent(A, 'a-passerad', { starts_at: inFuture(-HOUR) })
  const visible = ['a-fa-kvar', 'a-oppen', 'a-slapps-snart', 'b-bara-gratis', 'b-oppen', 'b-slutsald', 'b-utan-typer']
  const hidden = { utkast: 'a-utkast', inställt: 'a-installd', arkiverat: 'a-arkiverad' }
  await mkEvent(A, 'a-utkast', { status: 'draft' })
  const cancelledEv = await mkEvent(A, 'a-installd', { status: 'cancelled' })
  await mkEvent(A, 'a-arkiverad', { archived_at: inFuture(0) })
  await mkEvent(OFF, 'off-event')
  const evNoStripe = await mkEvent(UNPAID, 'ej-ansluten')

  // === 1. Listan ===
  const list = await call('app-events', { raw: true })
  ok(list.status === 200 && validateEventList(list.body).length === 0, '1: listan följer kontraktet', validateEventList(list.body))
  ok(list.headers.get('cache-control') === 'no-store', '1: Cache-Control: no-store')
  const slugs = list.body.events.map((e) => e.slug)
  ok(same([...slugs].sort(), [...visible, 'ej-ansluten'].sort()), '1: två arrangörers event, men inget demo, utkast, inställt, arkiverat, passerat eller från inaktiv arrangör', slugs)
  ok(slugs[0] === 'b-oppen' && same(list.body.events.map((e) => e.starts_at), list.body.events.map((e) => e.starts_at).sort()), '1: sorterad på tid')
  ok(!/capacity|sold_count|stripe|payment_mode|is_demo/.test(JSON.stringify(list.body)), '1: inga interna fält')
  const bySlug = Object.fromEntries(list.body.events.map((e) => [e.slug, e]))
  ok(bySlug['a-oppen'].poster_landscape_url === POSTER && bySlug['b-oppen'].poster_landscape_url === null, '1: bara affischer från den egna lagringen')
  ok(bySlug['a-oppen'].web_url === 'https://biljetter.example.se/#/kop/a-oppen', '1: web_url är köpsidan')
  ok((await call('app-events', { method: 'POST', body: {} })).status === 405, '1: bara GET')

  // === Ett event ===
  const detail = await call('app-events?slug=a-oppen')
  ok(detail.status === 200 && validateEventDetail(detail.body).length === 0, 'slug: följer kontraktet', validateEventDetail(detail.body))
  ok(Object.keys(bySlug['a-oppen']).every((k) => same(detail.body.event[k], bySlug['a-oppen'][k])), 'slug: samma värden som i listan')
  ok(same(detail.body.event.ticket_types.map((t) => t.name), ['Vuxen', 'Barn', 'Student']), 'slug: biljettyper i sort_order', detail.body.event.ticket_types)
  ok(detail.body.event.max_tickets === 6 && detail.body.event.legal_name === 'Org A AB' && detail.body.event.terms_url === 'https://example.se/villkor', 'slug: gräns, villkor och säljare')
  ok(detail.body.event.service_fee_ore === 0 && (await call('app-events?slug=b-oppen')).body.event.service_fee_ore === 700, 'slug: avgiften är den som create-order tar ut (0 för direktbetalning)')
  const demoDetail = await call('app-events?slug=demo-event')
  ok(demoDetail.status === 200 && validateEventDetail(demoDetail.body).length === 0, 'slug: demoeventet går att hämta')
  ok((await call('app-events?slug=a-passerad')).body.event.sales_state === 'ended', 'slug: passerat event ger ended')
  for (const [label, slug] of [...Object.entries(hidden), ['inaktiv arrangör', 'off-event'], ['okänt', 'finns-inte'], ['tomt', '']]) {
    const r = await call(`app-events?slug=${slug}`)
    ok(r.status === 404 && r.body.code === 'EVENT_NOT_FOUND', `slug: ${label} ger 404 EVENT_NOT_FOUND`, r)
  }

  // === 2. Samma priser och status som /evenemang ===
  // Webbens egen fråga som anonym besökare, och webbens egna funktioner.
  const anon = jwt({ role: 'anon' })
  const web = await (await fetch(`${h.restUrl}/events?select=*,ticket_types(*),organizers(name,slug,is_demo)&order=starts_at.asc`, { headers: { authorization: `Bearer ${anon}` } })).json()
  const webShown = web.filter((e) => !e.organizers?.is_demo)
  ok(web.some((e) => e.slug === 'demo-event') && !webShown.some((e) => e.slug === 'demo-event'), '2: demoeventet döljs på /evenemang men kan läsas av köpsidan')
  for (const slug of [...visible, 'ej-ansluten']) {
    const w = webShown.find((e) => e.slug === slug), a = bySlug[slug]
    const prices = w.ticket_types.map((t) => t.price_ore)
    const state = computeSalesState({ salesOpenAt: w.sales_open_at, startsAt: w.starts_at, soldCount: w.sold_count, capacity: w.capacity })
    const min = a.free_ticket_names.length ? 0 : a.from_price_ore
    ok(a.sales_state === state && min === (prices.length ? Math.min(...prices) : null) && a.to_price_ore === (prices.length ? Math.max(...prices) : null)
      && a.low_stock === (state === 'open' && prices.length > 0 && isLowStock(w.capacity, w.sold_count)), `2: ${slug} har samma pris, status och "få kvar" som webben (${state})`, a)
  }
  ok(bySlug['a-fa-kvar'].low_stock && !bySlug['a-slapps-snart'].low_stock && !bySlug['b-slutsald'].low_stock, '2: low_stock bara medan biljetterna säljs')
  const pub = (await call('public-events')).body.events.map((e) => e.slug)
  ok(!pub.includes('demo-event') && pub.includes('a-oppen') && pub.includes('b-oppen'), '2: public-events döljer demoeventet, inte de andra', pub)

  // === 3-4. order-status ===
  let n = 0
  const code = () => `TEST${String(++n).padStart(22, '0')}`
  async function mkOrder(ev, items, { email = 'kopare@example.com', status = 'paid' } = {}) {
    const id = (await q(`insert into orders(event_id,buyer_name,buyer_email,status,total_ore,paid_at) values ($1,'Hemlig Köpare',$2,$3,15000,$4) returning id`, [ev.id, email, status, status === 'paid' ? inFuture(0) : null]))[0].id
    const tickets = []
    for (const [name, qty, price, listPrice] of items) {
      await q(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,$3,$4,6,$5)`, [id, ev.types[name], qty, price, listPrice])
      if (status !== 'paid') continue
      for (let i = 0; i < qty; i++) {
        tickets.push((await q(`insert into tickets(order_id,event_id,ticket_code,holder_name,ticket_type_id) values ($1,$2,$3,'Hemlig Köpare',$4) returning id, ticket_code`, [id, ev.id, code(), ev.types[name]]))[0])
      }
    }
    return { id, tickets }
  }
  const responses = []
  async function status(id) {
    const r = await call(`order-status?order_id=${id}`), old = await call(`old:order-status?order_id=${id}`)
    responses.push(r.body)
    const errors = validateOrderStatus(r.body)
    if (errors.length) ok(false, 'order-status följer kontraktet', errors)
    // Allt som fanns före fas 2 ska vara exakt likadant.
    const onlyOld = { ...r.body, tickets: r.body.tickets?.map((t) => ({ ticket_code: t.ticket_code, qr_url: t.qr_url })) ?? null, event: { title: r.body.event.title, venue: r.body.event.venue, starts_at: r.body.event.starts_at } }
    delete onlyOld.related_orders
    if (!same(onlyOld, old.body)) ok(false, 'order-status: gamla fält oförändrade', { onlyOld, old: old.body })
    return r.body
  }
  const split = async (orderId, ids, name, email, target = null, codes = null) =>
    (await q(`select * from split_paid_order($1,$2,$3,$4,$5,$6,$7,$8)`, [orderId, ids, A, randomUUID(), name, email, target, codes]))[0]

  // 100 % rabatt på Vuxen: fortfarande en betald biljettyp.
  const main = await mkOrder(evA, [['Vuxen', 4, 0, 15000], ['Barn', 1, 0, 0]])
  await q(`update tickets set status='checked_in', checked_in_at=now() where id=$1`, [main.tickets[0].id])
  const s1 = await status(main.id)
  ok(s1.status === 'paid' && s1.tickets.length === 5 && same(s1.related_orders, []), '3: betald order, inga delar', s1)
  ok(s1.tickets.find((t) => t.id === main.tickets[0].id).status === 'checked_in' && s1.tickets.filter((t) => t.status === 'valid').length === 4, '3: incheckad biljett syns')
  ok(s1.tickets.filter((t) => t.is_free).length === 1 && s1.tickets.find((t) => t.is_free).ticket_type === 'Barn', '3: bara gratistypen är is_free, inte rabatterad vuxen')
  ok(s1.event.slug === 'a-oppen' && s1.event.organizer_name === 'Org org-a' && s1.event.poster_landscape_url === POSTER, '3: event med slug, arrangör och affisch')

  const mine = await split(main.id, [main.tickets[1].id], null, ' Kopare@Example.com ')
  const friend = await split(main.id, [main.tickets[2].id, main.tickets[3].id], 'Vän', 'van@example.com')
  ok(mine.outcome === 'split' && friend.outcome === 'split', '3: ordern delas två gånger', { mine, friend })
  const s2 = await status(main.id)
  ok(same(s2.related_orders, [mine.new_order_id]), '3: del med samma e-post finns, del med annan e-post finns INTE', s2.related_orders)
  ok(s2.tickets.length === 2 && !JSON.stringify(s2).includes(friend.new_order_id), '3: överlämnade biljetter syns inte i ursprungsordern')
  const sFriend = await status(friend.new_order_id)
  ok(sFriend.tickets.length === 2 && same(sFriend.related_orders, []), '3: vännen ser sina biljetter men inte resten av köpet', sFriend)
  ok(same((await status(mine.new_order_id)).related_orders, []), '3: en utbruten del pekar aldrig uppåt')
  const again = await split(friend.new_order_id, [main.tickets[3].id], null, null)
  ok(same((await status(friend.new_order_id)).related_orders, [again.new_order_id]), '3: delas vännens del igen ser vännen sin nya del')
  ok(same((await status(main.id)).related_orders, [mine.new_order_id]), '3: men den första köparen ser den inte')

  const moving = await mkOrder(evA, [['Vuxen', 2, 15000, 15000]])
  const beforeMove = await status(moving.id)
  const newCodes = [code(), code()]
  const moved = (await q(`select * from move_paid_order($1,$2,$3,$4,$5)`, [moving.id, evFew.id, A, newCodes, randomUUID()]))[0]
  await q(`update events set starts_at=$2 where id=$1`, [evFew.id, inFuture(12 * DAY)])
  const afterMove = await status(moving.id)
  ok(moved.outcome === 'moved' && same(afterMove.tickets.map((t) => t.ticket_code), newCodes.toSorted()) && afterMove.tickets.every((t) => t.status === 'valid' && t.ticket_type === 'Vuxen' && t.is_free === false), '4: flyttad order visar bara de nya koderna', { moved, afterMove })
  ok(afterMove.event.slug === 'a-fa-kvar' && afterMove.event.starts_at !== beforeMove.event.starts_at, '4: flyttad order visar den nya tiden')

  const refunded = await mkOrder(evA, [['Vuxen', 1, 15000, 15000]])
  await q(`select * from cancel_paid_order($1)`, [refunded.id])
  const sRef = await status(refunded.id)
  ok(sRef.status === 'cancelled' && sRef.tickets === null && sRef.ticket_count === null && same(sRef.related_orders, []), '4: återbetald order ger cancelled och tickets: null', sRef)
  const onCancelled = await mkOrder(cancelledEv, [['Vuxen', 1, 15000, 15000]])
  const sCan = await status(onCancelled.id)
  ok(sCan.event.status === 'cancelled' && sCan.tickets.length === 1, '4: inställd föreställning ger event.status cancelled', sCan)
  for (const st of ['pending', 'expired']) ok((await status((await mkOrder(evA, [['Vuxen', 1, 15000, 15000]], { status: st })).id)).tickets === null, `4: ${st} ger inga biljetter`)
  const legacyPrice = await mkOrder(evA, [['Vuxen', 1, 15000, null]])
  ok((await status(legacyPrice.id)).tickets[0].is_free === null, '4: gammalt köp utan listpris ger is_free: null')
  ok(!/Hemlig|example\.com|buyer|email|holder|total_ore|stripe/i.test(JSON.stringify(responses).replaceAll('http://127.0.0.1', '')), 'order-status lämnar aldrig ut namn, e-post eller betalning')
  ok((await call(`order-status?order_id=${randomUUID()}`)).status === 404, 'okänd order ger 404')

  // === create-order ===
  const buy = (ev, items, extra = {}) => ({ slug: ev.slug, items: items.map(([t, qty]) => ({ ticket_type_id: ev.types[t] ?? t, qty })), name: 'Test Köpare', email: 'web@example.com', accepted_terms: true, ...extra })
  const created = await call('create-order', { body: buy(evB, [['Vuxen', 2], ['Barn', 1]]) })
  ok(created.status === 200 && validateCreateOrder(created.body).length === 0, 'create-order: checkout_url, order_id och expires_at', created)
  const row = (await q(`select * from orders where id=$1`, [created.body.order_id]))[0]
  ok(row?.status === 'pending' && Math.abs(new Date(created.body.expires_at) - row.expires_at) < 1000, 'create-order: order_id är ordern, expires_at är sluttiden')
  await q(`insert into discount_codes(code,discount_type,value,organizer_id,valid_until,active,max_uses,used_count) values ('GAMMAL','percent',10,$1,now()-interval '1 day',true,null,0),('AVSTANGD','percent',10,$1,null,false,null,0),('SLUT','percent',10,$1,null,true,1,1),('ANNAN','percent',10,$2,null,true,null,0)`, [B, A])
  const stripeFail = await mkEvent(B, 'stripefel', { title: 'STRIPEFEL' })
  const rejects = [
    ['INVALID_REQUEST', 400, 'inte json'], ['INVALID_REQUEST', 400, buy(evB, [['Vuxen', 1]], { slug: '' })], ['NAME_REQUIRED', 400, buy(evB, [['Vuxen', 1]], { name: ' ' })],
    ['EMAIL_INVALID', 400, buy(evB, [['Vuxen', 1]], { email: 'x' })], ['CART_EMPTY', 400, buy(evB, [])], ['INVALID_REQUEST', 400, buy(evB, [['', 1]])],
    ['INVALID_REQUEST', 400, buy(evB, [['Vuxen', 0]])], ['INVALID_REQUEST', 400, buy(evB, [['Vuxen', 1], ['Vuxen', 1]])], ['TOO_MANY_TICKETS', 400, buy(evB, [['Vuxen', 7]])],
    ['EVENT_NOT_FOUND', 404, buy(evB, [['Vuxen', 1]], { slug: 'finns-inte' })], ['EVENT_NOT_FOUND', 404, buy(cancelledEv, [['Vuxen', 1]])], ['SALES_NOT_OPEN', 409, buy(evSoon, [['Vuxen', 1]])],
    ['EVENT_ENDED', 409, buy(ended, [['Vuxen', 1]])], ['TERMS_NOT_ACCEPTED', 400, buy(evA, [['Vuxen', 1]], { accepted_terms: false })], ['PAYMENTS_UNAVAILABLE', 409, buy(evNoStripe, [['Vuxen', 1]])],
    ['TICKET_TYPE_NOT_FOUND', 404, buy(evB, [[evA.types.Vuxen, 1]])], ['FREE_NEEDS_PAID', 409, buy(evB, [['Barn', 1]])], ['FREE_LIMIT', 409, buy(evB, [['Barn', 3], ['Vuxen', 1]])],
    ...['FINNSINTE', 'GAMMAL', 'AVSTANGD', 'SLUT', 'ANNAN'].map((c) => ['DISCOUNT_INVALID', 400, buy(evB, [['Vuxen', 1]], { discount_code: c })]),
    ['SOLD_OUT', 409, buy(evSold, [['Vuxen', 1]])], ['PAYMENT_ERROR', 502, buy(stripeFail, [['Vuxen', 1]])],
  ]
  for (const [expected, httpStatus, body] of rejects) {
    const r = await call('create-order', { body }), old = await call('old:create-order', { body })
    const { code: _c, ...rest } = r.body, { code: _o, ...oldRest } = old.body
    ok(r.status === httpStatus && r.body.code === expected && validateError(r.body, CREATE_ORDER_CODES).length === 0 && old.status === httpStatus && same(rest, oldRest) && (_o === undefined || _o === _c),
      `create-order: ${expected} (${r.body.error}), text och status som förut`, { r, old })
  }
  ok((await q(`select sold_count from events where id=$1`, [stripeFail.id]))[0].sold_count === 0, 'create-order: Stripe-fel släpper platserna')

  // === Högst 200 event ===
  await q(`insert into events(slug,title,starts_at,status,capacity,organizer_id) select 'm-'||i, 'Många', now() + interval '100 days' + i * interval '1 hour', 'published', 10, $1 from generate_series(1,210) i`, [B])
  ok((await call('app-events')).body.events.length === 200, '1: högst 200 event')
  await q(`delete from events where slug like 'm-%'`)

  // === 5. Webbköpet hela vägen, i webbläsare ===
  vite = spawn(join(repo, 'node_modules/.bin/vite'), ['--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repo, env: { ...process.env, VITE_SUPABASE_URL: h.url, VITE_SUPABASE_ANON_KEY: anon, VITE_SENTRY_DSN: '' }, stdio: 'ignore' })
  const web0 = `http://127.0.0.1:${WEB_PORT}`
  for (let i = 0; i < 60; i++) { if (await fetch(web0).then((r) => r.ok, () => false)) break; await sleep(250) }
  browser = await chromium.launch()
  page = await browser.newPage()
  page.on('pageerror', (e) => pageErrors.push(e.message))
  // Inget annat än de lokala servrarna får nås.
  await page.route((u) => u.hostname !== '127.0.0.1', (route) => route.abort())
  await page.route('https://checkout.stripe.test/**', async (route) => {
    const u = new URL(route.request().url()), orderId = u.searchParams.get('order')
    const paid = await call('stripe-webhook', { body: { id: `evt_${orderId}`, type: 'checkout.session.completed', data: { object: { id: `cs_${orderId}`, client_reference_id: orderId, payment_intent: `pi_${orderId}`, payment_status: 'paid' } } }, headers: { 'stripe-signature': 'x' }, text: true })
    if (paid.status !== 200) pageErrors.push(`webhook ${paid.status} ${paid.body}`)
    await route.fulfill({ status: 303, headers: { location: u.searchParams.get('success').replace('https://biljetter.example.se', web0) } })
  })
  await page.goto(`${web0}/#/evenemang`)
  await page.getByText('b-oppen').first().waitFor()
  ok(!(await page.content()).includes('demo-event'), '5: /evenemang visar inte demoeventet')
  async function purchase(slug, terms) {
    await page.goto(`${web0}/#/kop/${slug}`)
    await page.getByRole('button', { name: /fler|öka|\+/i }).first().click()
    await page.getByLabel(/namn/i).first().fill('Webb Köpare')
    await page.getByLabel(/e-post/i).first().fill('webb@example.com')
    if (terms) await page.getByRole('checkbox').first().check()
    await page.locator('button[type=submit]').click()
    await page.getByText('Dina biljetter är klara').waitFor({ timeout: 8000 })
    const orderId = new URL(page.url().replace('#/', '')).searchParams.get('order')
    const s = await status(orderId)
    return { orderId, s, shown: (await page.content()).includes(s.tickets?.[0]?.ticket_code) }
  }
  const bought = await purchase('a-oppen', true)
  ok(bought.s.status === 'paid' && bought.s.tickets.length === 1 && bought.shown, '5: köp på webben går hela vägen till biljetten', bought)
  const boughtDemo = await purchase('demo-event', false)
  ok(boughtDemo.s.status === 'paid' && boughtDemo.shown, '5: direktlänken till demoeventets köpsida fungerar')

  // === Länken från mejlet, utan appen ===
  await page.goto('about:blank')
  await page.goto(`${web0}/app/biljett/index.html#order=${bought.orderId}`)
  await page.getByText('Dina biljetter är klara').waitFor({ timeout: 8000 })
  ok(page.url() === `${web0}/#/biljett?order=${bought.orderId}` && (await page.content()).includes(bought.s.tickets[0].ticket_code), 'länk: /app/biljett/ leder till bekräftelsesidan', page.url())
  for (const bad of ['', '#order=x', `#order=${bought.orderId}"><script>`]) {
    await page.goto('about:blank')
    await page.goto(`${web0}/app/biljett/index.html${bad}`)
    ok(await page.getByText('Länken är inte komplett').isVisible(), `länk: "${bad.slice(0, 12)}" stannar på sidan med förklaring`)
  }
  ok(pageErrors.length === 0, 'inga fel i webbläsaren', pageErrors)
  ok(!/Hemlig|webb@example\.com|kopare@example\.com/i.test(h.logs()), 'loggarna innehåller inga personuppgifter')
} catch (e) {
  console.error('AVBRÖTS:', e, pageErrors)
  console.error(await page?.locator('body').innerText().catch(() => ''))
  console.error(h.logs().slice(-3000))
  failures++
} finally {
  await browser?.close()
  vite?.kill('SIGKILL')
  h.cleanup()
}
console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
