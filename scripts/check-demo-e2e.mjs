#!/usr/bin/env node
// Demon till Apples granskare (Rideau 2.0, fas 4), ordern 4.6: kör de
// riktiga edge-funktionerna och adminsidan mot en riktig Postgres +
// PostgREST. Rör aldrig produktionen.
//
// Kräver samma som scripts/edge-harness.mjs:
//   npm i --no-save pg@8 deno@2 && node scripts/check-demo-e2e.mjs
// BASELINE = jämförelseversionen för create-order (standard 8950776, main
// före fas 4). OUT_DIR sparar skärmbilder och PDF:en.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { repo, sleep, startHarness } from './edge-harness.mjs'

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const WEB_PORT = 57990, CRON = 'cron-hemlighet'
const h = await startHarness({
  name: 'demo-e2e',
  portBase: 57432,
  baseline: process.env.BASELINE ?? '8950776',
  functions: ['admin-demo-tickets', 'admin-scanner-access', 'scanner-connect', 'list-events', 'scan-ticket', 'admit-group', 'create-order',
    'app-events', 'public-events', 'public-embed', 'admin-events', 'admin-event-tickets', 'admin-recent-orders', 'admin-list-organizers',
    'admin-list-stuck-emails', 'retry-confirmation-emails', 'admin-resend-tickets', 'admin-cancel-order', 'admin-move-order', 'admin-split-order',
    'export-sales', 'platform-export-revenue'],
  oldFunctions: ['create-order'],
  env: { STRIPE_SECRET_KEY: 'sk_test_pahittad', RESEND_API_KEY: '', CRON_SECRET: CRON, PLATFORM_FEE_MODE: 'flat_per_ticket', PLATFORM_FEE_FLAT_ORE: '700' },
  imports: { 'npm:stripe@17': pathToFileURL(join(repo, 'scripts/fixtures/stripe-mock.mjs')).href },
})
const { q, call, jwt, users } = h
let vite, browser
const pageErrors = []

try {
  // === Testdata ===
  const DAY = 24 * 3_600_000
  const inFuture = (ms) => new Date(Math.floor((Date.now() + ms) / 1000) * 1000).toISOString()
  const mkOrg = async (slug, demo = false) => (await q(`insert into organizers(name,slug,is_demo,active,payment_mode,stripe_account_id,stripe_onboarding_complete) values ($1,$2,$3,true,'connect','acct_test',true) returning id`, [`Org ${slug}`, slug, demo]))[0].id
  const A = await mkOrg('org-a'), DEMO = await mkOrg('testscenen', true)
  const mkEvent = async (org, slug, startsAt, { status = 'published', types = ['Vuxen', 'Barn'] } = {}) => {
    const id = (await q(`insert into events(slug,title,venue,starts_at,status,capacity,organizer_id) values ($1,'Samma titel','Aulan',$2,$3,100,$4) returning id`, [slug, startsAt, status, org]))[0].id
    const ids = []
    for (const [i, name] of types.entries()) ids.push((await q(`insert into ticket_types(event_id,name,price_ore,vat_rate,sort_order) values ($1,$2,12000,6,$3) returning id`, [id, name, i]))[0].id)
    return { id, slug, types: ids }
  }
  let n = 0
  const mkOrder = async (ev, qty = 2) => {
    const id = (await q(`insert into orders(event_id,buyer_name,buyer_email,status,total_ore,paid_at,platform_fee_ore,platform_fee_vat_ore) values ($1,'Riktig Köpare','riktig@example.com','paid',$2,now()-interval '1 hour',1400,280) returning id`, [ev.id, 12000 * qty]))[0].id
    await q(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,$3,12000,6,12000)`, [id, ev.types[0], qty])
    const codes = []
    for (let i = 0; i < qty; i++) {
      codes.push(`RIKTIG${String(++n).padStart(20, '0')}`)
      await q(`insert into tickets(order_id,event_id,ticket_code,holder_name,ticket_type_id) values ($1,$2,$3,'Riktig Person',$4)`, [id, ev.id, codes.at(-1), ev.types[0]])
    }
    await q(`update events set sold_count = sold_count + $2 where id=$1`, [ev.id, qty])
    return { id, codes }
  }
  // Demoeventet skapas med samma SQL som i produktionen, två gånger.
  const demoSql = readFileSync(join(repo, 'scripts/sql/create-demo-event.sql'), 'utf8')
  await q(`update organizers set is_demo=false where id=$1`, [DEMO])
  await q(demoSql)
  ok((await q(`select 1 from events`)).length === 0, '4.1: skriptet skapar inget event hos en vanlig arrangör')
  await q(`update organizers set is_demo=true where id=$1`, [DEMO])
  await q(demoSql)
  await q(demoSql)
  const demoRow = (await q(`select * from events`))
  ok(demoRow.length === 1 && demoRow[0].organizer_id === DEMO && demoRow[0].status === 'published' && demoRow[0].category && demoRow[0].city && demoRow[0].starts_at > new Date(Date.now() + 365 * DAY), '4.1: ett publicerat demoevent, långt fram, med kategori och ort')
  const demoEv = { id: demoRow[0].id, slug: demoRow[0].slug, types: (await q(`select id from ticket_types where event_id=$1 order by sort_order`, [demoRow[0].id])).map((r) => r.id) }
  ok(demoEv.types.length === 2, '4.1: två biljettyper')
  const evA = await mkEvent(A, 'a-kommande', inFuture(30 * DAY)), evA2 = await mkEvent(A, 'a-kommande-2', inFuture(31 * DAY))
  const evDemo2 = await mkEvent(DEMO, 'demo-2', inFuture(40 * DAY))
  const evDraft = await mkEvent(DEMO, 'demo-utkast', inFuture(40 * DAY), { status: 'draft' }), evOneType = await mkEvent(DEMO, 'demo-en-typ', inFuture(40 * DAY), { types: ['Vuxen'] })
  const orderA = await mkOrder(evA), orderDemoReal = await mkOrder(demoEv) // ett riktigt köp på demoeventet

  const session = async (org, platform = false) => {
    const id = randomUUID(), exp = Math.floor(Date.now() / 1000) + 3600
    const token = jwt({ role: 'authenticated', sub: id, exp })
    await q(`insert into auth.users values ($1)`, [id])
    await q(platform ? `insert into platform_admins(user_id) values ($1)` : `insert into organizer_members(user_id,organizer_id) values ($1,$2)`, platform ? [id] : [id, org])
    users.set(token, id)
    return { token, id, exp }
  }
  const adminA = await session(A), adminDemo = await session(DEMO), platform = await session(null, true)
  const as = (org) => ({ token: platform.token, headers: { 'x-organizer-id': org } })

  // === 4.6 punkt 1: vem som får ===
  const demoCalls = [
    ['skapa demokod', 'admin-scanner-access', { body: { action: 'create_demo' } }],
    ['lista demoevent', 'admin-demo-tickets', {}],
    ['skapa/återställa demobiljetter', 'admin-demo-tickets', { body: { event_id: demoEv.id } }],
    ['ladda ner PDF', `admin-demo-tickets?format=pdf&event_id=${demoEv.id}`, {}],
  ]
  for (const [label, target, opts] of demoCalls) {
    const denied = async (who, auth, status, code) => {
      const r = await call(target, { ...opts, ...auth })
      ok(r.status === status && (!code || r.body.code === code), `1: ${label} nekas för ${who}`, r)
    }
    await denied('utloggad', {}, 401)
    await denied('vanlig arrangörs admin', { token: adminA.token }, 403, 'PLATFORM_ADMIN_REQUIRED')
    await denied('demoarrangörens egen admin', { token: adminDemo.token }, 403, 'PLATFORM_ADMIN_REQUIRED')
    await denied('arrangörsadmin som skickar X-Organizer-Id', { token: adminA.token, headers: { 'x-organizer-id': DEMO } }, 403, 'PLATFORM_ADMIN_REQUIRED')
    await denied('plattformsadmin hos en vanlig arrangör', as(A), 403, 'NOT_DEMO_ORGANIZER')
    await denied('plattformsadmin utan vald arrangör', { token: platform.token }, 401)
  }
  for (const [label, id] of [['en vanlig arrangörs event', evA.id], ['okänt event', randomUUID()], ['trasigt id', 'x'], ['utan id', undefined]]) {
    ok((await call('admin-demo-tickets', { ...as(DEMO), body: { event_id: id } })).status === 404, `1: ${label} ger 404`)
    ok((await call(`admin-demo-tickets?format=pdf&event_id=${id ?? ''}`, as(DEMO))).status === 404, `1: PDF för ${label} ger 404`)
  }
  ok((await call('admin-demo-tickets', { ...as(DEMO), body: { event_id: evDraft.id } })).body.code === 'NOT_PUBLISHED', '1: utkast nekas')
  ok((await call('admin-demo-tickets', { ...as(DEMO), body: { event_id: evOneType.id } })).body.code === 'NEEDS_TWO_TYPES', '1: event med en biljettyp nekas')
  ok((await call(`admin-demo-tickets?format=pdf&event_id=${demoEv.id}`, as(DEMO))).status === 409, '1: PDF utan biljetter ger 409')
  const CODES = ['A', 'B', 'C', 'D', 'E'].map((c) => `NEKAD${c}`)
  ok((await q(`select prepare_demo_tickets($1,$2) r`, [evA.id, CODES]))[0].r === 'not_demo_event', '1: databasen nekar också event hos vanlig arrangör')
  const dbError = (sql, params) => q(sql, params).then(() => null, (e) => e.message)
  const demoInsert = `insert into orders(event_id,buyer_name,buyer_email,status,total_ore,demo_kind) values ($1,'x','x','paid',$2,'single')`
  ok(/not_demo_event/.test(await dbError(demoInsert, [evA.id, 0])), '1: databasen tar inte emot en demoorder på ett vanligt event')
  ok(/no_money/.test(await dbError(demoInsert, [demoEv.id, 100])), '1: en demoorder kan inte ha ett belopp')
  ok(/demo_order_locked/.test(await dbError(`update orders set demo_kind='single' where id=$1`, [orderA.id])), '1: en riktig order kan inte bli demoorder')
  ok((await q(`select has_function_privilege('anon','prepare_demo_tickets(uuid,text[])','execute') a, has_function_privilege('authenticated','prepare_demo_tickets(uuid,text[])','execute') b`)).every((r) => !r.a && !r.b), '1: databasfunktionen är stängd för webbens nyckel')
  ok((await q(`select count(*)::int c from orders where demo_kind is not null`))[0].c === 0 && (await q(`select count(*)::int c from scanner_invites`))[0].c === 0, '1: inget skapades av de nekade anropen')

  // === 4.6 punkt 3: listor, export och statistik, före och efter ===
  // Riktiga ordrar finns på båda arrangörernas event, så att svaren inte är
  // tomma. Därefter ska inget svar ändras av att demobiljetterna finns.
  const today = new Date().toISOString().slice(0, 10), yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10)
  async function snapshot() {
    const out = {}
    const add = async (key, target, opts = {}) => {
      const r = await call(target, opts)
      if (r.status !== 200) out[`${key} STATUS`] = r.status
      const body = r.body
      if (body && typeof body === 'object') for (const k of ['server_time', 'generated_at']) delete body[k]
      out[key] = body
    }
    await Promise.all([
      add('app-events', 'app-events'), add('public-events', 'public-events'),
      add('public-embed', 'public-embed?organizer=org-a'),
      add('platform csv', `platform-export-revenue?format=csv&scope=range&from=${yesterday}&to=${today}`, { token: platform.token, text: true }),
      add('platform sie', `platform-export-revenue?format=sie&scope=range&from=${yesterday}&to=${today}`, { token: platform.token, text: true }),
      ...[['demo', DEMO, demoEv], ['A', A, evA]].flatMap(([name, org, ev]) => [
        add(`${name} köparlista`, `admin-event-tickets?event_id=${ev.id}`, as(org)),
        add(`${name} senaste ordrar`, 'admin-recent-orders', as(org)),
        add(`${name} sök`, 'admin-recent-orders?q=demo', as(org)),
        add(`${name} fastnade mejl`, 'admin-list-stuck-emails', as(org)),
        ...['event', 'range'].flatMap((scope) => ['csv', 'sie'].map((format) =>
          add(`${name} export ${scope} ${format}`, `export-sales?format=${format}&scope=${scope}&event_id=${ev.id}&from=${yesterday}&to=${today}`, { ...as(org), text: true }))),
      ]),
    ])
    // Antalet ordrar i admin-events styr om eventet får raderas och ska
    // därför räkna allt. Allt annat i svaret ska vara oförändrat.
    for (const [name, org] of [['demo', DEMO], ['A', A]]) {
      out[`${name} översikt`] = (await call('admin-events', as(org))).body.events.map(({ order_count: _c, ...e }) => e)
      out[`${name} statistik till CORE`] = (await q(`select core_event_stats($1) s`, [org]))[0].s
    }
    out['sålda platser'] = await q(`select id, sold_count from events order by id`)
    out['sålda per biljettyp'] = await q(`select id, sold_count from ticket_types order by id`)
    return out
  }
  const before = await snapshot()
  ok(!Object.keys(before).some((k) => k.endsWith('STATUS')), '3: alla listor och exporter svarar', Object.keys(before).filter((k) => k.endsWith('STATUS')))
  ok(before['demo export event csv'].includes(orderDemoReal.id) && before['demo statistik till CORE'].find((e) => e.event_id === demoEv.id).sold === 2 && before['demo köparlista'].orders.length === 1, '3: riktiga köp på ett demoevent räknas som vanligt')

  // === 4.3: skapa ===
  const status = async (id = demoEv.id) => (await call('admin-demo-tickets', as(DEMO))).body.events.find((e) => e.id === id)?.tickets
  ok(same(await status(), { total: 0, checked_in: 0 }), '4.3: inga demobiljetter från början')
  const both = await Promise.all([1, 2].map(() => call('admin-demo-tickets', { ...as(DEMO), body: { event_id: demoEv.id } })))
  ok(same(both.map((r) => r.body.result).sort(), ['created', 'reset']), '4.3: två samtidiga klick ger en uppsättning', both)
  const demoTickets = (ev = demoEv) => q(`select t.ticket_code, t.status, t.checked_in_at, t.holder_name, t.id, o.demo_kind, o.id order_id, tt.name type from tickets t join orders o on o.id=t.order_id join ticket_types tt on tt.id=t.ticket_type_id where o.demo_kind is not null and o.event_id=$1 order by o.demo_kind, tt.sort_order, t.ticket_code`, [ev.id])
  const made = await demoTickets()
  ok(same(made.map((t) => [t.demo_kind, t.type, t.status]), [['checked_in', 'Vuxen', 'checked_in'], ['group', 'Vuxen', 'valid'], ['group', 'Vuxen', 'valid'], ['group', 'Barn', 'valid'], ['single', 'Vuxen', 'valid']]), '4.3: en grupp på tre, en enkel och en incheckad', made)
  ok(new Set(made.map((t) => t.ticket_code)).size === 5 && made.every((t) => /^[0-9A-Z]{26}$/.test(t.ticket_code)), '4.3: koder av samma slag som riktiga biljetter')
  ok(same(await status(), { total: 5, checked_in: 1 }), '4.3: admin ser 1 av 5 incheckade')

  const diff = (x) => Object.keys(before).filter((k) => !same(before[k], x[k]))
  ok(same(diff(await snapshot()), []), '3: inget svar ändras när demobiljetterna finns', diff(await snapshot()))
  const organizers = (await call('admin-list-organizers', { token: platform.token })).body.organizers
  ok(organizers.length >= 2 && organizers.every((o) => o.is_demo === (o.id === DEMO)), 'admin-list-organizers säger vilken arrangör som är demo')
  for (const [name, target] of [['app-events', 'app-events'], ['public-events', 'public-events'], ['public-embed för en annan arrangör', 'public-embed?organizer=org-a']]) {
    ok(!JSON.stringify(await call(target)).includes(demoEv.slug), `3: demoeventet syns inte i ${name}`)
  }

  // === Inga mejl ===
  const group = made.filter((t) => t.demo_kind === 'group'), single = made.find((t) => t.demo_kind === 'single'), used = made.find((t) => t.demo_kind === 'checked_in')
  await q(`update orders set confirmation_email_sent_at=now() where demo_kind is null`)
  await q(`update orders set created_at=now()-interval '2 hours' where demo_kind is not null`)
  const retry = await call('retry-confirmation-emails', { token: CRON, body: {} })
  ok(retry.status === 200, 'mejl: omförsöket går att köra', retry)
  const resent = await call('admin-resend-tickets', { ...as(DEMO), body: { order_id: single.order_id, to: 'nagon@example.com' } })
  ok(resent.status !== 200 || resent.body.sent !== true, 'mejl: manuellt utskick skickar inget', resent)
  ok((await q(`select claim_confirmation_email($1,true) c`, [single.order_id]))[0].c === false, 'mejl: spärren nekar demoordrar även vid manuellt utskick')
  ok((await q(`select claim_confirmation_email($1,true) c`, [orderA.id]))[0].c === true, 'mejl: vanliga ordrar går igenom spärren som förut')
  ok((await q(`select * from orders where demo_kind is not null`)).every((o) => o.confirmation_email_attempts === 0 && !o.confirmation_email_claimed_at && !o.confirmation_email_sent_at && o.buyer_email.endsWith('.invalid')), 'mejl: inget försök har gjorts för demoordrarna')
  await q(`update orders set confirmation_email_sent_at=null, confirmation_email_claimed_at=null where demo_kind is null`)

  // === En demoorder går inte att ändra ===
  await call('admin-cancel-order', { ...as(DEMO), body: { order_id: single.order_id } })
  await call('admin-move-order', { ...as(DEMO), body: { order_id: single.order_id, target_event_id: evDemo2.id } })
  await call('admin-split-order', { ...as(DEMO), body: { order_id: group[0].order_id, ticket_ids: [group[0].id], send_email: false } })
  ok(/demo_order_locked/.test(await dbError(`update orders set event_id=$2 where id=$1`, [single.order_id, evDemo2.id])), 'låst: databasen nekar flytt')
  ok(same(await demoTickets(), made) && (await q(`select count(*)::int c from orders`))[0].c === 5, 'låst: avboka, flytta och dela ändrar ingenting')

  // === 4.2: demokoden ===
  const code = await call('admin-scanner-access', { ...as(DEMO), body: { action: 'create_demo' } })
  const days = (Date.parse(code.body.invite.redeem_until) - Date.now()) / DAY
  ok(code.status === 201 && days > 59.99 && days <= 60 && code.body.invite.max_devices === 50 && code.body.invite.date_to === null, '4.2: koden kan lösas in i 60 dagar av 50 telefoner', code)
  const normal = await call('admin-scanner-access', { token: adminDemo.token, body: { action: 'create', date_from: today, date_to: null, redeem_until: '2099-01-01', max_devices: 5 } })
  ok((Date.parse(normal.body.invite.redeem_until) - Date.now()) / DAY <= 1, '4.2: en vanlig kod har kvar 24 timmar, oavsett vad som skickas')
  let ip = 0
  const connect = (c) => call('scanner-connect', { body: { code: c, device_name: 'Granskare' }, headers: { 'cf-connecting-ip': `198.51.100.${++ip}` } })
  await q(`update scanner_invites set created_at=now()-interval '59 days', redeem_until=now()+interval '1 day' where id=$1`, [code.body.invite.id])
  const phones = await Promise.all([1, 2, 3].map(() => connect(code.body.code)))
  ok(phones.every((p) => p.status === 200), '4.2: tre telefoner ansluter med samma kod, dag 59')
  const key = phones[0].body.token

  // === 4.6 punkt 2: dagregeln ===
  const scan = (token, ticket_code, event_id) => call('scan-ticket', { token, body: { ticket_code, event_id, device: 'Entré' } })
  const listed = (await call('list-events', { token: key })).body.events.find((e) => e.id === demoEv.id)
  ok(listed.checkin_open === true && listed.sold_count === 7 && listed.checked_in_count === 1, '2: demoeventet är öppet i dag, med demobiljetterna i skannerns antal', listed)
  const keyA = (await connect((await call('admin-scanner-access', { token: adminA.token, body: { action: 'create', date_from: today, date_to: null } })).body.code)).body.token
  const listedA = (await call('list-events', { token: keyA })).body.events
  ok(listedA.length === 2 && listedA.every((e) => !e.checkin_open) && listedA[0].sold_count === 2, '2: vanliga föreställningar öppnar först på sin dag', listedA)
  const early = await scan(keyA, orderA.codes[0], evA.id)
  ok(early.body.result === 'invalid' && early.body.reason === 'not_today', '2: en vanlig biljett nekas en annan dag', early)
  ok((await call('admit-group', { token: keyA, body: { ticket_code: orderA.codes[0], event_id: evA.id } })).body.code === 'NOT_TODAY', '2: och grupper släpps inte in')
  ok((await scan(keyA, single.ticket_code, evA.id)).body.message === (await scan(keyA, 'FINNSINTE', evA.id)).body.message, '2: en demobiljett är okänd för en annan arrangörs telefon')

  // === Granskarens rundtur, två gånger med återställning emellan ===
  const others = () => q(`select t.* from tickets t join orders o on o.id=t.order_id where o.demo_kind is null order by t.id`)
  await call('admin-demo-tickets', { ...as(DEMO), body: { event_id: evDemo2.id } })
  const other = (await demoTickets(evDemo2))[4]
  await scan(key, orderDemoReal.codes[0], demoEv.id) // ett riktigt köp på demoeventet
  await scan(key, other.ticket_code, evDemo2.id)
  const realBefore = await others(), otherDemoBefore = await demoTickets(evDemo2)
  const logBefore = await q(`select * from ticket_scans where ticket_id <> all($1) order by id`, [made.map((t) => t.id)])
  const afterReal = await snapshot()
  for (const round of [1, 2]) {
    const s = await scan(key, single.ticket_code, demoEv.id)
    ok(s.body.result === 'ok' && s.body.ticket_type === 'Vuxen' && s.body.group_size === 1 && s.body.holder_name === 'Demo Single', `runda ${round}: enkel biljett släpps in`, s)
    const u = await scan(key, used.ticket_code, demoEv.id)
    ok(u.body.result === 'duplicate' && u.body.checked_in_at !== null && !/gruppen/.test(u.body.message), `runda ${round}: redan incheckad`, u)
    const g = await scan(key, group[0].ticket_code, demoEv.id)
    ok(g.body.result === 'ok' && g.body.group_size === 3 && g.body.group_remaining === 2, `runda ${round}: gruppens första biljett`, g)
    ok((await call('admit-group', { token: key, body: { ticket_code: group[0].ticket_code, event_id: demoEv.id } })).body.admitted === 2, `runda ${round}: hela gruppen släpps in`)
    ok(/gruppen/.test((await scan(key, group[1].ticket_code, demoEv.id)).body.message), `runda ${round}: "Insläppt med gruppen"`)
    ok(same(await status(), { total: 5, checked_in: 5 }), `runda ${round}: alla fem är incheckade`)
    const scanned = await snapshot()
    ok(Object.keys(afterReal).every((k) => same(afterReal[k], scanned[k])), `3, runda ${round}: skannade demobiljetter ändrar ingen lista, export eller statistik`, Object.keys(afterReal).filter((k) => !same(afterReal[k], scanned[k])))
    const reset = await call('admin-demo-tickets', { ...as(DEMO), body: { event_id: demoEv.id } })
    const now = await demoTickets()
    ok(reset.body.result === 'reset' && same(now.map((t) => [t.id, t.ticket_code, t.status]), made.map((t) => [t.id, t.ticket_code, t.status])) && now.every((t) => (t.checked_in_at !== null) === (t.demo_kind === 'checked_in')), `4, runda ${round}: återställt, med samma koder`, now)
    ok((await q(`select count(*)::int c from ticket_scans where ticket_id = any($1)`, [made.map((t) => t.id)]))[0].c === 0, `4, runda ${round}: skanningsloggen för demobiljetterna är tömd`)
  }
  ok(same(await others(), realBefore) && realBefore.some((t) => t.status === 'checked_in'), '4: riktiga biljetter rörs inte av återställningen, inte ens på demoeventet')
  ok(same(await demoTickets(evDemo2), otherDemoBefore), '4: ett annat demoevents biljetter rörs inte')
  ok(same(await q(`select * from ticket_scans where ticket_id <> all($1) order by id`, [made.map((t) => t.id)]), logBefore), '4: övrig skanningslogg rörs inte')

  // === Demokoden stängs av som andra koder ===
  ok((await call('admin-scanner-access', as(DEMO))).body.invites.some((i) => i.id === code.body.invite.id && i.connected_devices === 3), '4.2: koden syns i listan över koder')
  await call('admin-scanner-access', { ...as(DEMO), body: { action: 'revoke_invite', invite_id: code.body.invite.id } })
  ok((await connect(code.body.code)).status === 404 && (await call('list-events', { token: key })).status === 200, '4.2: avstängd kod tar inte emot fler telefoner')
  await call('admin-scanner-access', { ...as(DEMO), body: { action: 'revoke_all' } })
  ok((await call('list-events', { token: key })).body.code === 'KEY_REVOKED', '4.2: "stäng av alla" tar även granskarens telefoner')

  // === 4.6 punkt 5: create-order ===
  const buy = (extra = {}) => ({ slug: evA2.slug, items: [{ ticket_type_id: evA2.types[0], qty: 1 }], name: 'Test', email: 'k@example.com', ...extra })
  async function order(name, body) {
    const r = await call(name, { body })
    const params = JSON.parse(new URL(r.body.checkout_url).searchParams.get('params'))
    // Det enda som ska skilja två likadana köp åt är order-id och tid.
    const text = JSON.stringify({ keys: Object.keys(r.body), params: { ...params, expires_at: 0 } }).replaceAll(r.body.order_id, 'ORDER')
    return { text, params, status: r.status }
  }
  const oldOrder = await order('old:create-order', buy())
  for (const [label, extra] of [['utan client', {}], ['client: "web"', { client: 'web' }], ['client: null', { client: null }], ['client: ["app"]', { client: ['app'] }]]) {
    ok((await order('create-order', buy(extra))).text === oldOrder.text, `5: ${label} ger samma svar och skickar samma sak till Stripe som före fas 4`)
  }
  const appOrder = await order('create-order', buy({ client: 'app' }))
  ok(appOrder.params.cancel_url === 'https://biljetter.example.se/kop-avbrutet/', '5: client: "app" leder tillbaka-länken till /kop-avbrutet/', appOrder.params.cancel_url)
  ok(appOrder.text.replace(JSON.stringify(appOrder.params.cancel_url), JSON.stringify(oldOrder.params.cancel_url)) === oldOrder.text, '5: inget annat skiljer')
  const blocked = await call('create-order', { body: { ...buy(), slug: demoEv.slug, items: [{ ticket_type_id: demoEv.types[0], qty: 1 }] } })
  ok(blocked.status === 409 && blocked.body.code === 'SALES_NOT_OPEN', '4.1: demoeventet går inte att köpa biljetter till', blocked)

  // === Webben ===
  const anon = jwt({ role: 'anon' })
  vite = spawn(join(repo, 'node_modules/.bin/vite'), ['--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repo, env: { ...process.env, VITE_SUPABASE_URL: h.url, VITE_SUPABASE_ANON_KEY: anon, VITE_SENTRY_DSN: '' }, stdio: 'ignore' })
  const web = `http://127.0.0.1:${WEB_PORT}`
  for (let i = 0; i < 60; i++) { if (await fetch(web).then((r) => r.ok, () => false)) break; await sleep(250) }
  browser = await chromium.launch()
  const open = async (user, org, options) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2, ...options })
    await context.route((u) => u.hostname !== '127.0.0.1', (route) => route.abort())
    if (user) {
      await context.addInitScript(([s, o]) => { localStorage.setItem('sb-127-auth-token', s); if (o) localStorage.setItem('scenpass_active_organizer_id', o) },
        [JSON.stringify({ access_token: user.token, refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: user.exp, user: { id: user.id, aud: 'authenticated', email: 'test@example.com' } }), org])
    }
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    page.on('pageerror', (e) => pageErrors.push(e.message))
    return page
  }
  const shot = async (page, name) => { if (process.env.OUT_DIR) { await sleep(400); await page.screenshot({ path: join(process.env.OUT_DIR, `${name}.png`), fullPage: true }) } }
  const publicPage = await open()
  await publicPage.goto(`${web}/#/evenemang`)
  await publicPage.getByText('Samma titel').first().waitFor()
  ok(!(await publicPage.content()).includes('Rideau Demo Show'), '3: demoeventet syns inte på /evenemang')
  await q(`update events set poster_portrait_url=$1, poster_landscape_url=$1`, [`${web}/apple-touch-icon.png`])
  await publicPage.goto('about:blank')
  await publicPage.goto(`${web}/#/skylt`)
  await publicPage.locator('.signage-slide').first().waitFor({ state: 'attached' })
  const slides = await publicPage.locator('.signage-slide .signage-poster img').evaluateAll((els) => els.map((e) => e.alt))
  ok(same(slides, ['Samma titel']), '3: demoeventet syns inte på skylten, trots affisch', slides)
  await publicPage.goto(`${web}/kop-avbrutet/index.html`)
  const text = (await publicPage.locator('main').innerText()).replace(/\s+/g, ' ').trim()
  ok(text === 'Köpet är inte klart. Stäng fönstret för att gå tillbaka till appen.' && (await publicPage.locator('a, script[src*="http"], button').count()) === 0, '4.5: sidan har texten från ordern och inga länkar', text)
  await publicPage.setViewportSize({ width: 390, height: 844 })
  await shot(publicPage, 'kop-avbrutet')

  for (const [who, user, org] of [['demoarrangörens admin', adminDemo], ['plattformsadmin hos en vanlig arrangör', platform, A]]) {
    const p = await open(user, org)
    await p.goto(`${web}/#/admin/skanner`)
    await p.getByRole('heading', { name: 'Telefoner' }).waitFor()
    ok((await p.getByText('Demo för Apples granskare').count()) === 0, `admin: ${who} ser ingen demoruta`)
  }
  const admin = await open(platform, DEMO)
  await admin.goto(`${web}/#/admin/skanner`)
  const row = admin.locator('.card', { hasText: 'Rideau Demo Show' })
  await row.getByText('1 av 5 demobiljetter incheckade').waitFor()
  const [download] = await Promise.all([admin.waitForEvent('download'), row.getByRole('button', { name: 'Ladda ner PDF' }).click()])
  const pdf = readFileSync(await download.path())
  ok(download.suggestedFilename().endsWith('.pdf') && pdf.subarray(0, 5).toString() === '%PDF-' && pdf.length > 5000, 'admin: PDF:en laddas ner', download.suggestedFilename())
  if (process.env.OUT_DIR) {
    writeFileSync(join(process.env.OUT_DIR, 'demo.pdf'), pdf)
    writeFileSync(join(process.env.OUT_DIR, 'demo-koder.json'), JSON.stringify(made.map((t) => [t.demo_kind, t.type, t.ticket_code])))
  }
  await q(`update tickets set status='checked_in', checked_in_at=now() where id=$1`, [single.id])
  await row.getByRole('button', { name: 'Återställ' }).click()
  await admin.getByRole('dialog').getByRole('button', { name: 'Återställ' }).click()
  await admin.getByText('Demobiljetterna är återställda.').waitFor()
  ok((await demoTickets()).find((t) => t.id === single.id).status === 'valid', 'admin: knappen Återställ fungerar')
  await shot(admin, 'admin-demo')
  await admin.getByRole('button', { name: 'Skapa demokod' }).click()
  await admin.getByRole('dialog').getByRole('button', { name: 'Skapa demokod' }).click()
  await admin.getByText('Koden kan inte visas igen').waitFor()
  ok((await q(`select count(*)::int c from scanner_invites where revoked_at is null and max_devices=50`))[0].c === 1, 'admin: knappen Skapa demokod visar koden')
  await shot(admin, 'admin-demokod')
  const phone = await open(platform, DEMO, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await phone.goto(`${web}/#/admin/skanner`)
  await phone.getByText('1 av 5 demobiljetter incheckade').first().waitFor()
  ok(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'admin: demorutan får plats på mobilen')
  await phone.getByText('Demo för Apples granskare').scrollIntoViewIfNeeded()
  await shot(phone, 'admin-demo-mobil')
  ok(pageErrors.length === 0, 'inga fel i webbläsaren', pageErrors)

  // === Arkivering och rollback ===
  await q(`update events set archived_at=now() where id=$1`, [demoEv.id])
  await q(`update orders set archived_at=now(), archived_reason='hidden' where event_id=$1`, [demoEv.id])
  ok((await q(`select count(*)::int c from orders where event_id=$1 and archived_at is not null`, [demoEv.id]))[0].c === 4, 'demoeventet går att arkivera med sina demobiljetter')
  const logs = h.logs()
  ok(![...made.map((t) => t.ticket_code), code.body.code, code.body.code.replace('-', ''), 'riktig@example.com', 'Riktig Köpare'].some((s) => logs.includes(s)), 'loggarna innehåller inga koder eller personuppgifter')
  const real = await others()
  await h.pool.query(readFileSync(join(repo, 'supabase/rollbacks', readdirSync(join(repo, 'supabase/rollbacks')).find((f) => f.includes('_demo_tickets_'))), 'utf8'))
  ok(same(await q(`select * from tickets order by id`), real) && (await q(`select 1 from information_schema.columns where table_name='orders' and column_name='demo_kind'`)).length === 0, 'rollback: demobiljetterna försvinner, riktiga biljetter är orörda')
  ok((await q(`select core_event_stats($1) s`, [A]))[0].s.find((e) => e.event_id === evA.id).sold === 2 && (await q(`select claim_confirmation_email($1,true) c`, [orderA.id]))[0].c === true, 'rollback: statistiken och mejlspärren fungerar som före')
} catch (e) {
  console.error('AVBRÖTS:', e, pageErrors)
  console.error(h.logs().slice(-3000))
  failures++
} finally {
  await browser?.close()
  vite?.kill('SIGKILL')
  h.cleanup()
}
console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
