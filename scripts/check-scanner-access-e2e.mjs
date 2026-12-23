#!/usr/bin/env node
// Skanneranslutning (Rideau 2.0, fas 1): kör de riktiga edge-funktionerna i
// Deno mot en riktig Postgres + PostgREST, med alla migrationer i repot.
// Rör aldrig produktionen. Täcker ordern 1.5 punkt 1-7, visar att den gamla
// delade token är stängd (fas 3) och jämför telefonnyckelns svar ett för ett
// mot koden före fas 3.
//
// Kräver: Postgres 16 lokalt (initdb/pg_ctl), Docker, Deno, git och `pg`:
//   npm i --no-save pg@8 deno@2 && node scripts/check-scanner-access-e2e.mjs
// PGBIN pekar ut Postgres (standard /usr/lib/postgresql/16/bin), BASELINE
// jämförelseversionen (standard e35a28d, main före fas 3), RTT_MS lägger på
// en fördröjning per databasanrop i tidmätningen (standard 60).
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repo, sleep, startHarness } from './edge-harness.mjs'

const BASELINE = process.env.BASELINE ?? 'e35a28d'
const RTT_MS = Number(process.env.RTT_MS ?? 60)
// Den gamla delade token. Den är satt i miljön, för att visa att koden inte
// längre läser den.
const LEGACY = randomBytes(16).toString('hex')

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}

const h = await startHarness({
  name: 'scanner-e2e',
  portBase: 55432,
  baseline: BASELINE,
  functions: ['list-events', 'scan-ticket', 'admit-group', 'scanner-connect', 'scanner-disconnect', 'admin-scanner-access'],
  oldFunctions: ['list-events', 'scan-ticket', 'admit-group'],
  env: { SCANNER_BEARER_TOKEN: LEGACY },
})
const { pool, q, call, jwt, users } = h

try {
  // === Testdata ===
  const HOUR = 3_600_000
  const { stockholmDate, nextDate } = await import(join(repo, 'supabase/functions/_shared/scannerRules.ts'))
  const today = stockholmDate(new Date())
  const tomorrow = nextDate(today)
  const mkOrg = async (slug, demo = false) => (await q(`insert into organizers(name, slug, is_demo) values ($1,$2,$3) returning id`, [`Org ${slug}`, slug, demo]))[0].id
  const A = await mkOrg('org-a'), B = await mkOrg('org-b'), DEMO = await mkOrg('org-demo', true)
  const mkEvent = async (org, startsAt, title) => (await q(
    `insert into events(slug,title,venue,starts_at,status,capacity,organizer_id) values ($1,$2,'Aulan',$3,'published',100,$4) returning id`,
    [`e-${randomUUID()}`, title, startsAt, org]))[0].id
  const at = (date, time = '12:00:00Z') => `${date}T${time}`
  const evToday = await mkEvent(A, at(today), 'A i dag')
  const evTomorrow = await mkEvent(A, at(tomorrow), 'A i morgon')
  const evLater = await mkEvent(A, new Date(Date.now() + 20 * 24 * HOUR).toISOString(), 'A senare')
  const evB = await mkEvent(B, at(today), 'B i dag')
  const evDemo = await mkEvent(DEMO, new Date(Date.now() + 90 * 24 * HOUR).toISOString(), 'Demo')
  let n = 0
  async function mkOrder(event, count = 1) {
    const tt = (await q(`insert into ticket_types(event_id,name,price_ore) values ($1,'Vuxen',12000) returning id`, [event]))[0].id
    const order = (await q(`insert into orders(event_id,buyer_name,buyer_email,status,total_ore) values ($1,'Test','test@example.com','paid',$2) returning id`, [event, 12000 * count]))[0].id
    await q(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,$3,12000,6,12000)`, [order, tt, count])
    const codes = []
    for (let i = 0; i < count; i++) {
      const code = `TEST${String(++n).padStart(22, '0')}`
      await q(`insert into tickets(order_id,event_id,ticket_code,holder_name,ticket_type_id) values ($1,$2,$3,'Test Person',$4)`, [order, event, code, tt])
      codes.push(code)
    }
    return codes
  }
  const ticket = async (code) => (await q(`select * from tickets where ticket_code=$1`, [code]))[0]
  const session = async (org) => {
    const id = randomUUID(), token = `session-${id}`
    await q(`insert into auth.users values ($1)`, [id])
    await q(`insert into organizer_members(organizer_id,user_id) values ($1,$2)`, [org, id])
    users.set(token, id)
    return token
  }
  const adminA = await session(A), adminB = await session(B), adminDemo = await session(DEMO)
  const create = (admin, date_from, date_to, extra = {}) => call('admin-scanner-access', { token: admin, body: { action: 'create', date_from, date_to, ...extra } })
  let ipN = 0
  const connect = (code, ip = `198.51.100.${++ipN}`, device_name = 'iPhone test') =>
    call('scanner-connect', { body: { code, device_name }, headers: { 'cf-connecting-ip': ip } })
  const scan = (token, ticket_code, event_id, name = 'scan-ticket') => call(name, { token, body: { ticket_code, device: 'Entré 1', ...(event_id ? { event_id } : {}) } })

  // === Admin och anslutning ===
  const inviteA = await create(adminA, today, tomorrow)
  ok(inviteA.status === 201 && /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(inviteA.body.code), 'admin skapar en kod ABCD-EFGH', inviteA)
  ok(inviteA.body.url === `https://biljetter.example.se/app/skanner/#code=${inviteA.body.code.replace('-', '')}`, 'QR-länken har koden efter #')
  ok((await create(adminA, today, undefined)).status === 400, 'utelämnat date_to nekas (blir inte "tills vidare")')
  ok((await create(adminA, '2020-01-01', '2020-01-02')).status === 400, 'passerade datum nekas')
  ok((await call('admin-scanner-access', { token: 'fel' })).status === 401, 'admin utan inloggning nekas')
  const conA = await connect(` ${inviteA.body.code.toLowerCase().replace('-', ' ')} `)
  ok(conA.status === 200 && conA.body.organizer.slug === 'org-a' && conA.body.date_from === today && conA.body.date_to === tomorrow, 'telefonen ansluter (gemener och mellanslag tål)', conA)
  const keyA = conA.body.token
  const inviteB = await create(adminB, today, today)
  const keyB = (await connect(inviteB.body.code)).body.token
  const stored = JSON.stringify(await q(`select * from scanner_invites`)) + JSON.stringify(await q(`select * from scanner_devices`))
  ok(!stored.includes(keyA) && !stored.includes(keyA.slice(4)) && !stored.includes(inviteA.body.code.replace('-', '')), 'databasen har bara hashar')

  // === 1. Två arrangörer ===
  const listA = await call('list-events', { token: keyA })
  ok(JSON.stringify(listA.body.events.map((e) => e.id)) === JSON.stringify([evToday, evTomorrow]), '1: nyckel A ser bara A:s event i intervallet', listA)
  ok(JSON.stringify(listA.body.events.map((e) => e.checkin_open)) === '[true,false]', '1: checkin_open i dag/i morgon')
  ok(JSON.stringify(listA.body.access) === JSON.stringify({ organizer_name: 'Org org-a', date_from: today, date_to: tomorrow }), '1: access i svaret')
  const [codeB] = await mkOrder(evB)
  const foreign = await scan(keyA, codeB, evToday)
  const unknown = await scan(keyA, 'FINNSINTE', evToday)
  ok(foreign.status === 200 && JSON.stringify(foreign) === JSON.stringify(unknown), '1: B:s biljett ger exakt samma svar som okänd kod', { foreign, unknown })
  ok((await ticket(codeB)).status === 'valid', '1: B:s biljett checkas inte in')
  ok((await scan(keyA, codeB, evB)).body.code === 'EVENT_NOT_ALLOWED', '1: B:s event ger 403')
  const foreignGroup = await call('admit-group', { token: keyA, body: { ticket_code: codeB, event_id: evToday } })
  const unknownGroup = await call('admit-group', { token: keyA, body: { ticket_code: 'FINNSINTE', event_id: evToday } })
  ok(foreignGroup.status === 404 && JSON.stringify(foreignGroup) === JSON.stringify(unknownGroup), '1: B:s biljett kan inte gruppinsläppas, samma svar som okänd', foreignGroup)
  const groupB = await call('admit-group', { token: keyA, body: { ticket_code: codeB, event_id: evB } })
  ok(groupB.status === 403 && groupB.body.code === 'EVENT_NOT_ALLOWED', '1: gruppinsläpp på B:s event ger 403')

  // === 2. Datum ===
  const [g1, g2, g3] = await mkOrder(evToday, 3)
  const okScan = await scan(keyA, g1, evToday)
  ok(okScan.body.result === 'ok' && okScan.body.group_remaining === 2, '2: i dag går', okScan)
  ok((await scan(keyA, g1, evToday)).body.result === 'duplicate', '2: andra skanningen ger duplicate')
  const admitted = await call('admit-group', { token: keyA, body: { ticket_code: g1, event_id: evToday, device: 'Entré 1' } })
  ok(admitted.body.admitted === 2 && (await ticket(g3)).status === 'checked_in', '2: gruppinsläpp i dag går', admitted)
  const logged = await q(`select result, scanner_device_id from ticket_scans s join tickets t on t.id=s.ticket_id where ticket_code = any($1)`, [[g1, g2, g3]])
  ok(logged.length === 4 && logged.every((r) => r.scanner_device_id === conA.body.device_id), '2: scanner_device_id på alla loggrader, även group_ok', logged)
  const [tm1] = await mkOrder(evTomorrow)
  const notToday = await scan(keyA, tm1, evTomorrow)
  ok(notToday.body.result === 'invalid' && notToday.body.reason === 'not_today' && /^Föreställningen är .+ kl \d\d:\d\d\. Incheckningen öppnar samma dag\.$/.test(notToday.body.message), '2: i morgon ger not_today', notToday)
  ok((await ticket(tm1)).status === 'valid', '2: not_today checkar inte in')
  const groupTomorrow = await call('admit-group', { token: keyA, body: { ticket_code: tm1, event_id: evTomorrow } })
  ok(groupTomorrow.status === 409 && groupTomorrow.body.code === 'NOT_TODAY', '2: gruppinsläpp i morgon ger 409 NOT_TODAY', groupTomorrow)
  const wrong = await scan(keyA, tm1, evToday)
  ok(wrong.body.reason === 'wrong_event' && wrong.body.ticket_event_id === evTomorrow, '2: fel föreställning ger fortfarande wrong_event')
  ok(wrong.body.holder_name === 'Test Person', '2: namnet visas när biljettens dag ingår i telefonens dagar', wrong)
  const [later] = await mkOrder(evLater)
  const outside = await scan(keyA, later, evToday)
  ok(outside.body.reason === 'wrong_event' && outside.body.holder_name === null && !JSON.stringify(outside).includes('Test Person'), '2: utanför telefonens dagar döljs namnet', outside)
  ok(outside.body.event_title === 'A senare' && outside.body.ticket_event_starts_at !== null && outside.body.message.startsWith('Biljetten gäller A senare, '), '2: titel och tid finns kvar', outside)
  await q(`update orders set archived_at=now() where id=(select order_id from tickets where ticket_code=$1)`, [later])
  ok((await scan(keyA, later, evToday)).body.holder_name === null, '2: namnet döljs även när ordern är arkiverad')
  ok((await scan(keyA, later, evLater)).status === 403, '2: utanför intervallet ger 403')
  ok((await scan(keyA, g1)).status === 400 && (await scan(keyA, g1)).body.error === 'event_id krävs.', '2: utan event_id ger 400')
  ok((await scan(keyA, g1, 'inte-uuid')).status === 400, '2: trasigt event_id ger 400')
  // (Kl. 02:00 och 05:00 natten efter: check-scanner-access.test.mjs, med styrd klocka.)
  await q(`update scanner_devices set date_from='2020-01-01', date_to='2020-01-02' where id=$1`, [conA.body.device_id])
  const expired = await scan(keyA, g1, evToday)
  ok(expired.status === 401 && expired.body.code === 'KEY_EXPIRED', '2: utgången nyckel ger 401 KEY_EXPIRED', expired)
  await q(`update scanner_devices set date_from=$2, date_to=$3 where id=$1`, [conA.body.device_id, today, tomorrow])
  const keyDemo = (await connect((await create(adminDemo, today, null)).body.code)).body.token
  const [d1] = await mkOrder(evDemo)
  ok((await scan(keyDemo, d1, evDemo)).body.result === 'ok', '2: demoarrangör är undantagen från dagregeln')
  await sleep(300)
  ok((await q(`select last_used_at from scanner_devices where id=$1`, [conA.body.device_id]))[0].last_used_at !== null, 'last_used_at uppdateras')

  // === 3. Avstängning ===
  ok((await call('admin-scanner-access', { token: adminB, body: { action: 'revoke_device', device_id: conA.body.device_id } })).status === 404, '3: annan arrangörs telefon ger 404')
  ok((await call('admin-scanner-access', { token: adminB, body: { action: 'revoke_invite', invite_id: inviteA.body.invite.id } })).status === 404, '3: annan arrangörs kod ger 404')
  await call('admin-scanner-access', { token: adminA, body: { action: 'revoke_device', device_id: conA.body.device_id } })
  const [fresh] = await mkOrder(evToday)
  for (const [name, opts] of [['scan-ticket', { body: { ticket_code: fresh, event_id: evToday } }], ['list-events', {}], ['admit-group', { body: { ticket_code: g1, event_id: evToday } }], ['scan-ticket', { body: 'inte json' }]]) {
    const r = await call(name, { token: keyA, ...opts })
    ok(r.status === 401 && r.body.code === 'KEY_REVOKED', `3: avstängd telefon får 401 KEY_REVOKED (${name})`, r)
  }
  ok((await ticket(fresh)).status === 'valid', '3: avstängd telefon checkar inte in')
  ok((await scan(`rsk_${'0'.repeat(64)}`, fresh, evToday)).body.code === 'UNAUTHORIZED', '3: okänd nyckel ger UNAUTHORIZED')
  const listed = await call('admin-scanner-access', { token: adminA })
  ok(listed.body.devices[0].status === 'revoked' && !JSON.stringify(listed.body).includes('hash'), '3: admin ser telefonen som avstängd, utan hashar', listed.body)
  ok((await call('scanner-disconnect', { token: keyB, body: {} })).body.disconnected === true && (await call('list-events', { token: keyB })).body.code === 'KEY_REVOKED', '3: scanner-disconnect stänger av den egna nyckeln')
  const invAll = await create(adminB, today, null)
  const keyAll = (await connect(invAll.body.code)).body.token
  await call('admin-scanner-access', { token: adminB, body: { action: 'revoke_all' } })
  ok((await call('list-events', { token: keyAll })).body.code === 'KEY_REVOKED' && (await connect(invAll.body.code)).status === 404, '3: stäng av alla tar både telefoner och koder')

  const invBoth = await create(adminA, today, today)
  const both1 = (await connect(invBoth.body.code)).body, both2 = (await connect(invBoth.body.code)).body
  const revokeBoth = (token) => call('admin-scanner-access', { token, body: { action: 'revoke_device', device_id: both1.device_id, also_invite: true } })
  ok((await revokeBoth(adminB)).status === 404 && (await call('list-events', { token: both1.token })).status === 200, '3: annan arrangör kan inte stänga av telefonen och koden')
  await call('admin-scanner-access', { token: adminA, body: { action: 'revoke_device', device_id: both2.device_id } })
  const both3 = await connect(invBoth.body.code)
  ok(both3.status === 200, '3: "bara telefonen" lämnar koden öppen')
  ok((await revokeBoth(adminA)).body.revoked === true && (await call('list-events', { token: both1.token })).body.code === 'KEY_REVOKED' && (await connect(invBoth.body.code)).status === 404, '3: "telefonen och koden" stänger av båda')
  ok((await call('list-events', { token: both3.body.token })).status === 200, '3: kodens övriga telefoner fungerar fortfarande')

  // === 4. Fem telefoner per kod, även samtidigt ===
  const five = (await create(adminA, today, today)).body
  const eight = await Promise.all(Array.from({ length: 8 }, () => connect(five.code)))
  ok(eight.filter((r) => r.status === 200).length === 5 && eight.filter((r) => r.status === 409 && r.body.code === 'CODE_FULL').length === 3, '4: åtta samtidiga på en kod för fem: 5 ansluter, 3 får CODE_FULL', eight.map((r) => r.status))
  ok((await q(`select count(*)::int c from scanner_devices where invite_id=$1`, [five.invite.id]))[0].c === 5, '4: exakt fem rader i databasen')

  // === 5. Spärr per IP ===
  const inv5 = (await create(adminA, today, today)).body
  const attempts = await Promise.all(Array.from({ length: 14 }, () => connect('ZZZZZZZZ', '203.0.113.7')))
  ok(attempts.filter((r) => r.status === 404 && r.body.code === 'CODE_INVALID').length === 10 && attempts.filter((r) => r.status === 429).length === 4, '5: exakt tio fel släpps igenom, sedan 429 (även parallellt)', attempts.map((r) => r.status))
  ok((await connect(inv5.code, '203.0.113.7')).body.code === 'TOO_MANY_ATTEMPTS', '5: spärrad IP får 429 även med rätt kod')
  ok((await connect(inv5.code, '203.0.113.8')).status === 200, '5: en annan IP kan fortfarande ansluta med koden')
  const spoof = await call('scanner-connect', { body: { code: inv5.code, device_name: 'x' }, headers: { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '9.9.9.9' } })
  ok(spoof.status === 429, '5: x-forwarded-for påverkar inte spärren')
  ok(!JSON.stringify(await q(`select * from scanner_connect_failures`)).includes('203.0.113'), '5: IP-adressen lagras inte i klartext')
  await q(`update scanner_connect_failures set created_at = now() - interval '16 minutes'`)
  ok((await connect('ZZZZZZZZ', '203.0.113.7')).status === 404, '5: spärren släpper efter 15 minuter')
  await q(`update scanner_connect_failures set created_at = now() - interval '25 hours'`)
  await pool.query((await q(`select command from cron.job where jobname='purge-scanner-connect-failures'`))[0].command)
  ok((await q(`select count(*)::int c from scanner_connect_failures`))[0].c === 0, '5: rader äldre än ett dygn rensas')
  await q(`update scanner_invites set redeem_until = now() - interval '1 minute' where id=$1`, [inv5.invite.id])
  const old = await connect(inv5.code), never = await connect('YYYYYYYY')
  ok(old.status === 404 && JSON.stringify(old) === JSON.stringify(never), '5: för gammal kod ger samma svar som okänd')

  // === 6. Delad token stängd, telefonnyckeln oförändrad ===
  await q(`update tickets set status='valid', checked_in_at=null, checked_in_by=null`)
  await q(`delete from ticket_scans`)
  const [l1, l2] = await mkOrder(evToday, 2)
  const [voided] = await mkOrder(evToday)
  await q(`update tickets set status='void' where ticket_code=$1`, [voided])
  ok((await call('old:list-events', { token: LEGACY })).status === 200 && (await call('old:scan-ticket', { token: LEGACY, body: { ticket_code: 'FINNSINTE' } })).status === 200, '6: före fas 3 släpps den delade token in (testet använder rätt token)')
  await q(`delete from ticket_scans`)
  for (const [name, body] of [['list-events'], ['scan-ticket', { ticket_code: l1, event_id: evToday }], ['admit-group', { ticket_code: l1, event_id: evToday }], ['scanner-disconnect', {}]]) {
    const closed = await call(name, { token: LEGACY, body })
    ok(closed.status === 401 && closed.body.code === 'UNAUTHORIZED' && JSON.stringify(closed) === JSON.stringify(await call(name, { token: 'fel', body })), `6: delad token ger samma 401 som en okänd (${name})`, closed)
  }
  ok((await ticket(l1)).status === 'valid' && (await q(`select count(*)::int c from ticket_scans`))[0].c === 0, '6: den delade token checkar inte in och loggar inget')
  const keyS = (await connect((await create(adminA, today, tomorrow)).body.code)).body.token
  const steps = [
    ['list-events', {}], ['scan-ticket', { body: { ticket_code: l1, device: 'E1', event_id: evToday } }],
    ['scan-ticket', { body: { ticket_code: l1, device: 'E1', event_id: evToday } }], ['scan-ticket', { body: { ticket_code: tm1, device: 'E1', event_id: evToday } }],
    ['scan-ticket', { body: { ticket_code: tm1, device: 'E1', event_id: evTomorrow } }], ['scan-ticket', { body: { ticket_code: codeB, event_id: evToday } }],
    ['scan-ticket', { body: { ticket_code: codeB, event_id: evB } }], ['scan-ticket', { body: { ticket_code: later, event_id: evToday } }],
    ['scan-ticket', { body: { ticket_code: 'FINNSINTE', event_id: evToday } }], ['scan-ticket', { body: { ticket_code: voided, event_id: evToday } }],
    ['scan-ticket', { body: {} }], ['scan-ticket', { body: 'inte json' }], ['scan-ticket', { body: { ticket_code: l1, event_id: 'x' } }],
    ['scan-ticket', { method: 'GET' }], ['admit-group', { body: { ticket_code: l1, event_id: evToday, device: 'E1' } }],
    ['admit-group', { body: { ticket_code: l1, event_id: evTomorrow } }], ['admit-group', { body: { ticket_code: voided, event_id: evToday } }],
    ['admit-group', { body: { ticket_code: codeB, event_id: evB } }], ['admit-group', { body: { ticket_code: l1 } }],
    ['scan-ticket', { body: { ticket_code: l2, event_id: evToday } }], ['list-events', {}],
  ]
  // Klockslag för själva körningen skiljer sig alltid; allt annat ska vara lika.
  const blurTime = (v) => JSON.stringify(v).replace(/"checked_in_at":"[^"]+"/g, '"checked_in_at":"T"').replace(/gruppen kl \d\d:\d\d/g, 'gruppen kl T')
  async function run(prefix) {
    await q(`update tickets set status='valid', checked_in_at=null, checked_in_by=null where status='checked_in'`)
    await q(`delete from ticket_scans`)
    const out = []
    for (const [name, opts] of steps) out.push(blurTime(await call(prefix + name, { token: keyS, ...opts })))
    out.push(JSON.stringify(await q(`select t.ticket_code, s.device, s.result, s.scanner_device_id from ticket_scans s left join tickets t on t.id=s.ticket_id order by 1 nulls first, 3, 2`)))
    return out
  }
  const before = await run('old:'), after = await run('')
  before.forEach((b, i) => ok(b === after[i], `6: telefonnyckeln oförändrad: ${steps[i] ? `${steps[i][0]} #${i + 1}` : 'loggrader'}`, { before: b, after: after[i] }))
  const wrongToken = await call('scan-ticket', { token: 'fel', body: { ticket_code: l1 } })
  ok(wrongToken.status === 401 && wrongToken.body.error === 'Ej behörig.' && wrongToken.body.code === 'UNAUTHORIZED', '6: fel token ger samma 401 plus code')

  // === Samma biljett skannas samtidigt ===
  // Fördröjningen gör att alla hinner läsa "valid" innan någon skriver.
  const keyRace = (await connect((await create(adminA, today, today)).body.code)).body.token
  h.rtt = 60
  const race = async (fn, token, count) => {
    const [code] = await mkOrder(evToday)
    const res = await Promise.all(Array.from({ length: count }, () => scan(token, code, evToday, fn)))
    const row = await ticket(code)
    const log = await q(`select result from ticket_scans where ticket_id=$1`, [row.id])
    return { res, row, oks: res.filter((r) => r.body.result === 'ok').length, logOks: log.filter((l) => l.result === 'ok').length, log: log.length }
  }
  for (const [label, token] of [['telefonnyckel', keyRace]]) {
    for (const count of [2, 8]) {
      const r = await race('scan-ticket', token, count)
      const dups = r.res.filter((x) => x.body.result === 'duplicate')
      ok(r.oks === 1 && dups.length === count - 1 && r.res.every((x) => x.status === 200), `samtidigt: ${count} telefoner med ${label} ger exakt en grön`, r.res.map((x) => x.body.result))
      ok(r.logOks === 1 && r.log === count, `samtidigt: loggen har en ok-rad av ${count} (${label})`, r)
      const okBody = r.res.find((x) => x.body.result === 'ok').body
      ok(dups.every((x) => x.body.checked_in_at === okBody.checked_in_at && x.body.message === null && x.body.group_remaining === 0 && Object.keys(x.body).join() === Object.keys(okBody).join()), `samtidigt: dubbletten visar tiden för den första (${label})`, dups[0])
    }
  }
  h.rtt = 300
  const [voidRace] = await mkOrder(evToday)
  const pendingScan = scan(keyRace, voidRace, evToday)
  await sleep(700) // läsningen går vid 300 ms, skrivningen vid 900 ms
  await q(`update tickets set status='void' where ticket_code=$1`, [voidRace])
  const voidRes = await pendingScan
  ok(voidRes.body.result === 'invalid' && voidRes.body.checked_in_at === null && (await ticket(voidRace)).status === 'void', 'samtidigt: en biljett som makuleras under skanningen släpps inte in', voidRes)
  h.rtt = 0

  // === 7. Rättigheter ===
  for (const role of ['anon', 'authenticated']) {
    for (const table of ['scanner_invites', 'scanner_devices', 'scanner_connect_failures']) {
      const r = await fetch(`${h.restUrl}/${table}`, { headers: { authorization: `Bearer ${jwt({ role })}` } })
      ok(r.status === 401 || r.status === 403, `7: ${role} kan inte läsa ${table}`, r.status)
    }
    for (const fn of ['redeem_scanner_invite(text,text,text,text)', 'admit_group(text,text,uuid,uuid,uuid)']) {
      ok((await q(`select has_function_privilege($1,$2,'execute') p`, [role, fn]))[0].p === false, `7: ${role} kan inte köra ${fn.split('(')[0]}`)
    }
  }
  const logs = h.logs()
  ok(![keyA, keyB, LEGACY, inviteA.body.code, inviteA.body.code.replace('-', ''), '203.0.113'].some((s) => logs.includes(s)), 'loggarna innehåller inga koder, nycklar eller IP-adresser')

  // === Tidmätning: 20 skanningar före och efter ===
  h.rtt = RTT_MS
  const keyT = (await connect((await create(adminA, today, today)).body.code)).body.token
  const median = (v) => v.sort((x, y) => x - y)[Math.floor(v.length / 2)]
  async function measure(name, token) {
    const codes = []
    for (let i = 0; i < 22; i++) codes.push(...(await mkOrder(evToday)))
    const times = []
    for (const code of codes) {
      const t = performance.now()
      const r = await scan(token, code, evToday, name)
      times.push(performance.now() - t)
      if (r.body.result !== 'ok') throw new Error('mätskanning misslyckades')
    }
    return Math.round(median(times.slice(2))) // de två första värmer upp
  }
  const mOld = await measure('old:scan-ticket', keyT), mDevice = await measure('scan-ticket', keyT)
  console.log(`\nTid per skanning, median av 20 (${RTT_MS} ms per databasanrop): före ${mOld} ms, efter ${mDevice} ms`)
  ok(mDevice - mOld <= 100, 'medianen ökar med högst 100 ms')

  // === Rollback går att köra ===
  h.rtt = 0
  await pool.query(readFileSync(join(repo, 'supabase/rollbacks/20261222144343_scanner_access_rollback.sql'), 'utf8'))
  await sleep(1000)
  ok((await call('old:admit-group', { token: LEGACY, body: { ticket_code: l1, event_id: evToday } })).status === 200, 'efter rollback fungerar den gamla admit-group')
  await pool.end()
} catch (e) {
  console.error('AVBRÖTS:', e)
  failures++
} finally {
  h.cleanup()
}
console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
