#!/usr/bin/env node
// Gallringen av personuppgifter (docs/gallring.md): databasfunktionen och
// spärrarna i de riktiga edge-funktionerna, mot en riktig Postgres +
// PostgREST. Rör aldrig produktionen.
//
// Kräver samma som scripts/edge-harness.mjs:
//   npm i --no-save pg@8 deno@2 && node scripts/check-purge-e2e.mjs
// OUT_DIR sparar en skärmbild av adminsidan.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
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

const WEB_PORT = 58990, CRON = 'cron-hemlighet'
const h = await startHarness({
  name: 'purge-e2e',
  portBase: 58432,
  functions: ['admin-event-tickets', 'admin-recent-orders', 'admin-list-stuck-emails', 'retry-confirmation-emails', 'admin-resend-tickets',
    'admin-move-order', 'admin-split-order', 'admin-cancel-order', 'admin-events', 'order-status', 'scan-ticket', 'export-sales', 'platform-export-revenue',
    'stripe-webhook', 'scanner-connect', 'admin-scanner-access'],
  env: { STRIPE_SECRET_KEY: 'sk_test_pahittad', STRIPE_WEBHOOK_SECRET: 'whsec_pahittad', RESEND_API_KEY: '', CRON_SECRET: CRON, PLATFORM_FEE_MODE: 'flat_per_ticket', PLATFORM_FEE_FLAT_ORE: '700' },
  imports: { 'npm:stripe@17': pathToFileURL(join(repo, 'scripts/fixtures/stripe-mock.mjs')).href },
})
const { q, call, jwt, users } = h
let vite, browser

try {
  const one = async (sql, params) => (await q(sql, params))[0]
  const purge = async (dry) => Object.fromEntries((await q(`select * from purge_personal_data($1)`, [dry])).map((r) => [r.rule, r.error_code ?? r.affected]))
  const thisYear = Number((await one(`select extract(year from now() at time zone 'Europe/Stockholm') y`)).y)

  // === Testdata: en rad på var sida om gränsen för varje regel ===
  const mkOrg = async (slug, demo = false) => (await one(`insert into organizers(name,slug,is_demo,active,payment_mode,stripe_account_id,stripe_onboarding_complete) values ($1,$2,$3,true,'connect','acct_test',true) returning id`, [`Org ${slug}`, slug, demo])).id
  const A = await mkOrg('org-a'), DEMO = await mkOrg('demo', true)
  let n = 0
  const mkEvent = async (starts, org = A) => {
    const id = (await one(`insert into events(slug,title,venue,starts_at,status,capacity,organizer_id) values ($1,'Föreställning','Aulan',${starts ?? 'null'},$2,500,$3) returning id`, [`ev-${++n}`, starts ? 'published' : 'draft', org])).id
    return { id, type: (await one(`insert into ticket_types(event_id,name,price_ore,vat_rate,sort_order) values ($1,'Vuxen',12000,6,0) returning id`, [id])).id }
  }
  const mkOrder = async (ev, { status = 'paid', paid = 'null', created = 'now()', qty = 1, tickets = status === 'paid', extra = {} } = {}) => {
    const cols = Object.keys(extra)
    const id = (await one(`insert into orders(event_id,buyer_name,buyer_email,status,total_ore,paid_at,created_at,platform_fee_ore,platform_fee_vat_ore${cols.map((c) => `,${c}`).join('')})
      values ($1,'Anna Köpare','anna@example.com',$2,$3,${paid},${created},700,140${cols.map((_, i) => `,$${i + 4}`).join('')}) returning id`, [ev.id, status, 12000 * qty, ...Object.values(extra)])).id
    await q(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,$3,12000,6,12000)`, [id, ev.type, qty])
    if (tickets) for (let i = 0; i < qty; i++) await q(`insert into tickets(order_id,event_id,ticket_code,holder_name,ticket_type_id) values ($1,$2,$3,'Anna Köpare',$4)`, [id, ev.id, `KOD${String(++n).padStart(23, '0')}`, ev.type])
    return id
  }
  const sthlm = (y, rest) => `timestamp '${y}-${rest}' at time zone 'Europe/Stockholm'`

  const soon = await mkEvent(`now() + interval '10 days'`), today = await mkEvent(`now()`)
  const waitOld = await mkEvent(`now() - interval '30 days 1 hour'`), waitNew = await mkEvent(`now() - interval '29 days 23 hours'`), noDate = await mkEvent(null)
  const OLD = `now() - interval '30 days 1 hour'`, NEW = `now() - interval '29 days 23 hours'`
  const Y8 = thisYear - 8
  const oldEvent = await mkEvent(sthlm(Y8, '06-01 18:00')), nextYearEvent = await mkEvent(sthlm(Y8 + 1, '01-01 00:30'))

  const expired = (created, more = {}) => mkOrder(soon, { status: 'expired', created, ...more })
  const event = (id, status, object, created = OLD) => q(`insert into webhook_events(provider,provider_event_id,payload,status,attempts,created_at) values ('stripe',$1,$2,$3,1,${created})`, [id, { id, type: 'checkout.session.completed', data: { object } }, status])
  const gone = { abandoned: await expired(OLD) }
  const kept = {
    'avbrutet, 29 dagar': await expired(NEW),
    'avbokat': await mkOrder(soon, { status: 'cancelled', created: OLD }),
    'väntande': await mkOrder(soon, { status: 'pending', created: OLD }),
    'utgånget men med betaldatum': await expired(OLD, { paid: OLD }),
    'utgånget men med Stripe-betalning': await expired(OLD, { extra: { stripe_payment_intent_id: 'pi_spar' } }),
    'utgånget men med biljett': await expired(OLD, { tickets: true }),
    'betalt utan paid_at': await mkOrder(soon, { created: OLD }),
  }
  for (const status of ['failed', 'needs_attention', 'received']) {
    kept[`händelse ${status} via client_reference_id`] = await expired(OLD)
    await event(`evt_${status}`, status, { client_reference_id: kept[`händelse ${status} via client_reference_id`] })
  }
  kept['händelse via metadata'] = await expired(OLD)
  await event('evt_meta', 'failed', { metadata: { order_id: kept['händelse via metadata'] } })
  kept['händelse via session-id'] = await expired(OLD, { extra: { stripe_session_id: 'cs_utred' } })
  await event('evt_session', 'needs_attention', { id: 'cs_utred' })
  gone.withDoneEvent = await expired(OLD)
  await event('evt_done_old', 'done', { client_reference_id: gone.withDoneEvent })
  await event('evt_done_new', 'done', { x: 1 }, NEW)

  // Betalda och återbetalda köp, svensk tid vid årsskiftet.
  gone.lastMinute = await mkOrder(oldEvent, { paid: sthlm(Y8, '12-31 23:30'), qty: 2 })
  kept['köp 00.30 på nyårsdagen'] = await mkOrder(oldEvent, { paid: sthlm(Y8 + 1, '01-01 00:30') })
  kept['föreställning 00.30 på nyårsdagen'] = await mkOrder(nextYearEvent, { paid: sthlm(Y8, '10-01 12:00') })
  gone.cancelled = await mkOrder(oldEvent, { status: 'cancelled', paid: sthlm(Y8, '05-01 12:00'), tickets: true })
  // Eget event: export-sales klarar inte ett event med ett köp utan paid_at.
  gone.noPaidAt = await mkOrder(await mkEvent(sthlm(Y8, '06-02 18:00')), { created: sthlm(Y8, '05-02 12:00') })
  gone.splitPart = await mkOrder(oldEvent, { paid: sthlm(Y8, '12-31 23:30'), extra: { split_from_order_id: gone.lastMinute } })
  gone.expiredPaid = await mkOrder(oldEvent, { status: 'expired', paid: sthlm(Y8, '05-03 12:00') })
  gone.noEventDate = await mkOrder(noDate, { paid: sthlm(Y8, '05-04 12:00') })
  gone.refundLater = await mkOrder(oldEvent, { paid: sthlm(Y8, '05-05 12:00'), extra: { stripe_payment_intent_id: 'pi_sen' } })
  kept['gammalt köp, föreställning i dag'] = await mkOrder(today, { paid: sthlm(Y8, '05-06 12:00') })
  const demoEv = await mkEvent(`now() + interval '1 year'`, DEMO)
  const demoOrder = (await one(`insert into orders(event_id,buyer_name,buyer_email,status,total_ore,demo_kind,created_at) values ($1,'Demo','demo@demo.invalid','paid',0,'single',${sthlm(Y8 - 3, '05-01 12:00')}) returning id`, [demoEv.id])).id

  // Väntelista, ansökningar, IP, skanningar, telefoner.
  for (const [ev, tag] of [[waitOld, 'bort'], [waitNew, 'kvar'], [noDate, 'kvar'], [soon, 'kvar']]) {
    for (const status of ['waiting', 'offered', 'removed']) await q(`insert into waitlist_entries(event_id,name,email,qty,status) values ($1,$2,$3,1,$4)`, [ev.id, tag, `${status}-${++n}@example.com`, status])
  }
  const Y1 = `now() - interval '12 months 1 hour'`, Y1NEW = `now() - interval '12 months' + interval '1 hour'`
  const appCols = (await q(`select column_name c, data_type t from information_schema.columns where table_name='organizer_applications' and is_nullable='NO' and column_default is null`)).filter((r) => r.c !== 'id')
  const application = async (status, created, reviewed, tag) => {
    const id = (await one(`insert into organizer_applications(${appCols.map((c) => c.c).join(',')}) values (${appCols.map((_, i) => `$${i + 1}`).join(',')}) returning id`, appCols.map((c) => (c.t === 'boolean' ? true : c.t === 'integer' ? 1 : 'x@example.com')))).id
    await q(`update organizer_applications set status=$2, created_at=${created}, reviewed_at=${reviewed} where id=$1`, [id, status])
    apps[id] = tag
  }
  const apps = {}
  await application('rejected', `now() - interval '2 years'`, Y1, 'bort')
  await application('rejected', `now() - interval '2 years'`, Y1NEW, 'kvar')
  await application('pending', Y1, 'null', 'bort')
  await application('pending', Y1NEW, 'null', 'kvar')
  await application('approved', `now() - interval '3 years'`, `now() - interval '3 years'`, 'kvar')
  for (const [at, ip] of [[OLD, '192.0.2.1'], [NEW, '192.0.2.2']]) await q(`insert into form_submission_attempts(form,ip_address,created_at) values ('organizer_application',$1,${at})`, [ip])

  const checkOrder = await mkOrder(today, { paid: 'now()', qty: 2 })
  const [oldCheck, newCheck] = await q(`select id from tickets where order_id=$1 order by id`, [checkOrder])
  for (const [t, at] of [[oldCheck, Y1], [newCheck, Y1NEW]]) {
    await q(`update tickets set status='checked_in', checked_in_by='Kalles telefon', checked_in_at=${at} where id=$1`, [t.id])
    await q(`insert into ticket_scans(ticket_id,scanned_at,result,device) values ($1,${at},'ok','Kalles telefon')`, [t.id])
  }
  const today0 = (await one(`select (now() at time zone 'Europe/Stockholm')::date::text d`)).d
  const invite = async (tag, { to = null, redeem = `now() - interval '3 years'`, revoked = 'null' } = {}) => (await one(`insert into scanner_invites(organizer_id,code_hash,date_from,date_to,redeem_until,max_devices,revoked_at) values ($1,$2,'2020-01-01',${to ?? 'null'},${redeem},5,${revoked}) returning id`, [A, `${tag}-${++n}`])).id
  const device = (inviteId, tag, { to = null, revoked = 'null' } = {}) => q(`insert into scanner_devices(organizer_id,invite_id,token_hash,device_name,date_from,date_to,revoked_at) values ($1,$2,$3,$4,'2020-01-01',${to ?? 'null'},${revoked})`, [A, inviteId, `h-${++n}`, tag])
  const D = `date '${today0}'`
  const expOld = `(${D} - interval '12 months' - interval '2 days')::date`, expNew = `(${D} - interval '12 months' + interval '1 day')::date`
  const invites = { bort: [], kvar: [] }
  const add = async (list, inv, devices) => { invites[list].push(await invite(list, inv)); for (const [tag, d] of devices) await device(invites[list].at(-1), tag, d) }
  await add('bort', { to: expOld }, [['bort', { to: expOld }], ['bort', { revoked: Y1 }]])
  await add('bort', { revoked: Y1 }, [])
  await add('kvar', { to: expNew }, [['kvar', { to: expNew }], ['bort', { to: expNew, revoked: Y1 }]])
  await add('kvar', {}, [['kvar', {}], ['kvar', { revoked: Y1NEW }]])       // gäller tills vidare
  await add('kvar', { redeem: `now() + interval '1 day'` }, [])              // ny kod, ingen telefon än
  await add('kvar', { revoked: Y1NEW, redeem: 'now()' }, [])
  await q(`insert into purge_log(run_id,run_at,dry_run,rule,affected) values (gen_random_uuid(),${Y1},false,'gammal',1), (gen_random_uuid(),${Y1NEW},false,'ny',1)`)

  // === Före ===
  const session = async (org, platform = false) => {
    const id = randomUUID(), exp = Math.floor(Date.now() / 1000) + 3600
    const token = jwt({ role: 'authenticated', sub: id, exp })
    await q(`insert into auth.users values ($1)`, [id])
    await q(platform ? `insert into platform_admins(user_id) values ($1)` : `insert into organizer_members(user_id,organizer_id) values ($1,$2)`, platform ? [id] : [id, org])
    users.set(token, id)
    return { token, id, exp }
  }
  const admin = await session(A), platform = await session(null, true)
  const sales = async () => {
    const out = {}
    const add = async (key, target, who) => { const r = await call(target, { token: who.token, text: true }); out[key] = `${r.status}\n${r.body.replace(/"generated_at":"[^"]*"/, '').replace(/^#GEN .*$/m, '')}` }
    for (const format of ['csv', 'sie']) {
      for (const [name, from, to] of [['gamla året', `${Y8}-01-01`, `${Y8 + 1}-01-31`], ['i år', `${thisYear}-01-01`, `${thisYear}-12-31`]]) {
        await add(`export-sales ${format} ${name}`, `export-sales?format=${format}&scope=range&from=${from}&to=${to}`, admin)
        await add(`platform-export-revenue ${format} ${name}`, `platform-export-revenue?format=${format}&scope=range&from=${from}&to=${to}`, platform)
      }
      await add(`export-sales ${format} event`, `export-sales?format=${format}&scope=event&event_id=${oldEvent.id}`, admin)
    }
    out['core_event_stats'] = JSON.stringify((await one(`select core_event_stats($1) s`, [A])).s)
    out['admin-events'] = JSON.stringify((await call('admin-events', { token: admin.token })).body.events)
    out['biljetter'] = JSON.stringify(await q(`select id, status, checked_in_at, ticket_code from tickets order by id`))
    out['order'] = JSON.stringify(await q(`select ${orderCols} from orders order by id`))
    out['orderrader'] = JSON.stringify(await q(`select * from order_items order by id`))
    return out
  }
  const orderCols = (await q(`select column_name c from information_schema.columns where table_schema='public' and table_name='orders' and column_name not in ('buyer_name','buyer_email','buyer_erased_at') order by 1`)).map((r) => r.c).join(',')
  const tables = ['orders', 'tickets', 'webhook_events', 'waitlist_entries', 'organizer_applications', 'form_submission_attempts', 'ticket_scans', 'scanner_devices', 'scanner_invites', 'order_items']
  const everything = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, JSON.stringify(await q(`select * from ${t} order by id`))])))
  const salesBefore = await sales(), allBefore = await everything()
  const badStatus = Object.keys(salesBefore).filter((k) => /^export|^platform/.test(k) && !salesBefore[k].startsWith('200'))
  ok(badStatus.length === 0 && salesBefore[`export-sales csv gamla året`].split('\n').length > 5, 'exporterna svarar och innehåller de gamla köpen', badStatus)

  // === Vem som får ===
  const priv = await one(`select has_function_privilege('anon','purge_personal_data(boolean)','execute') a, has_function_privilege('authenticated','purge_personal_data(boolean)','execute') b, has_function_privilege('service_role','purge_personal_data(boolean)','execute') s,
    has_table_privilege('anon','purge_log','select') la, has_table_privilege('authenticated','purge_log','select') lb, (select relrowsecurity from pg_class where relname='purge_log') rls, (select count(*)::int from pg_policies where tablename='purge_log') p`)
  ok(!priv.a && !priv.b && priv.s, 'bara service_role och postgres får köra funktionen', priv)
  ok(!priv.la && !priv.lb && priv.rls && priv.p === 0, 'loggtabellen är stängd: RLS på, inga policyer', priv)
  for (const role of ['anon', 'authenticated']) {
    const headers = { authorization: `Bearer ${jwt({ role })}`, 'content-type': 'application/json' }
    const rpc = await fetch(`${h.restUrl}/rpc/purge_personal_data`, { method: 'POST', headers, body: '{"p_dry_run":false}' })
    const log = await fetch(`${h.restUrl}/purge_log?select=id`, { headers })
    ok([401, 403].includes(rpc.status) && [401, 403].includes(log.status), `${role} nekas via API:t`, [rpc.status, log.status])
  }

  // === Provkörning ===
  const expected = { abandoned_orders: 2, webhook_payload: 1, waitlist: 3, applications: 2, form_attempts: 1, ticket_scans: 1, checked_in_by: 1, scanner_devices: 3, scanner_invites: 2, purchases: 7, purge_log: 1 }
  const dry = await purge(true)
  ok(same(dry, expected), 'provkörningen räknar rätt för varje regel', dry)
  ok(same(await purge(null), expected) && same(Object.fromEntries((await q(`select * from purge_personal_data()`)).map((r) => [r.rule, r.affected])), expected), 'utan värde, eller med null, blir det en provkörning')
  ok(same(await everything(), allBefore), 'provkörningen ändrar inget')
  ok(same(await one(`select count(distinct run_id)::int runs, count(*)::int n from purge_log where dry_run`), { runs: 3, n: 33 }), 'provkörningarna finns i loggen, märkta')

  // === En regel som misslyckas ===
  await q(`create function stopp() returns trigger language plpgsql as $$ begin raise exception 'anna@example.com'; end $$; create trigger stopp before delete on waitlist_entries for each row execute function stopp()`)
  // === Riktig körning ===
  const real = await purge(false)
  ok(same(real, { ...expected, waitlist: 'P0001' }), 'en regel misslyckas, de andra körs ändå', real)
  const logged = await q(`select rule, affected, error_code from purge_log where not dry_run and rule not in ('gammal','ny') order by id`)
  ok(logged.length === 11 && same(logged.find((r) => r.rule === 'waitlist'), { rule: 'waitlist', affected: null, error_code: 'P0001' }), 'felet syns i loggen', logged)
  ok(!/example\.com|Anna|Kalles/.test(JSON.stringify(await q(`select * from purge_log`))), 'loggen har inga personuppgifter')
  await q(`drop trigger stopp on waitlist_entries`)
  const second = await purge(false)
  ok(same(second, { ...Object.fromEntries(Object.keys(expected).map((k) => [k, 0])), waitlist: 3 }), 'nästa körning tar bara det som misslyckades', second)
  const settled = await everything()
  const third = await purge(false)
  ok(Object.values(third).every((v) => v === 0) && same(await everything(), settled), 'en körning till ändrar inget', third)

  // === Rätt rader ===
  const rows = await q(`select id, buyer_name, buyer_email, buyer_erased_at, demo_kind from orders`)
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
  for (const [label, id] of Object.entries(gone)) ok(byId[id].buyer_name === 'Raderad' && byId[id].buyer_email.endsWith('.invalid') && byId[id].buyer_erased_at, `raderad: ${label}`, byId[id])
  for (const [label, id] of Object.entries(kept)) ok(byId[id].buyer_name === 'Anna Köpare' && byId[id].buyer_email === 'anna@example.com' && !byId[id].buyer_erased_at, `kvar: ${label}`, byId[id])
  ok(byId[demoOrder].buyer_name === 'Demo' && !byId[demoOrder].buyer_erased_at, 'kvar: demoorder')
  ok(rows.filter((r) => r.buyer_erased_at).length === Object.keys(gone).length, 'inga andra ordrar är raderade')
  const mails = rows.filter((r) => r.buyer_erased_at).map((r) => r.buyer_email)
  ok(new Set(mails).size === mails.length, 'varje raderad order har en egen adress')
  const holders = await q(`select order_id, holder_name from tickets`)
  ok(holders.every((t) => (t.holder_name === 'Raderad') === Boolean(byId[t.order_id].buyer_erased_at)), 'biljettens namn följer ordern')
  ok(same((await q(`select distinct name from waitlist_entries`)).map((r) => r.name), ['kvar']) && (await q(`select 1 from waitlist_entries`)).length === 9, 'väntelistan: event utan datum och yngre än 30 dagar är kvar, alla statusar tas bort')
  ok(same((await q(`select id from organizer_applications`)).map((r) => apps[r.id]), ['kvar', 'kvar', 'kvar']), 'ansökningar: rätt rader är kvar, godkända rörs inte')
  ok(same((await q(`select ip_address::text ip from form_submission_attempts`)).map((r) => r.ip.replace('/32', '')), ['192.0.2.2']), 'IP-adresser: bara den yngre är kvar')
  ok(same((await q(`select ticket_id from ticket_scans`)).map((r) => r.ticket_id), [newCheck.id]), 'skanningar: bara den yngre är kvar')
  const checks = Object.fromEntries((await q(`select id, status, checked_in_by, checked_in_at from tickets where order_id=$1`, [checkOrder])).map((t) => [t.id, t]))
  ok(checks[oldCheck.id].checked_in_by === null && checks[oldCheck.id].status === 'checked_in' && checks[oldCheck.id].checked_in_at && checks[newCheck.id].checked_in_by === 'Kalles telefon', 'checked_in_by töms, status och tid är kvar')
  ok((await q(`select device_name from scanner_devices`)).every((d) => d.device_name === 'kvar') && (await q(`select 1 from scanner_devices`)).length === 3, 'telefoner: rätt rader är kvar')
  ok(same((await q(`select id from scanner_invites order by id`)).map((r) => r.id), [...invites.kvar].sort()), 'koder: tomma och gamla tas bort, nya och använda är kvar')
  const events = Object.fromEntries((await q(`select provider_event_id e, payload is null empty from webhook_events`)).map((r) => [r.e, r.empty]))
  ok(events.evt_done_old && Object.entries(events).filter(([, e]) => e).length === 1 && Object.keys(events).length === 7, 'Stripe-händelser: raderna är kvar, bara färdiga och gamla är tömda', events)

  // === Försäljning och bokföring ===
  const salesAfter = await sales()
  for (const k of Object.keys(salesBefore)) ok(salesAfter[k] === salesBefore[k], `oförändrat: ${k}`)

  // === Klockan vid årsskiftet: samma funktion med annan tid ===
  const def = (await one(`select pg_get_functiondef('purge_personal_data(boolean)'::regprocedure) d`)).d
  await q(def.replace('purge_personal_data(p_dry_run boolean DEFAULT true)', 'purge_vid(p_dry_run boolean, p_now timestamptz)').replace('v_now    timestamptz := now();', 'v_now    timestamptz := p_now;'))
  const target = kept['köp 00.30 på nyårsdagen'] // köpt år Y8+1, gallras 1 januari nästa år
  const client = await h.pool.connect()
  try {
    for (const [label, at, erased] of [['31 december 23.59', sthlm(thisYear, '12-31 23:59'), false], ['1 januari 00.00', sthlm(thisYear + 1, '01-01 00:00'), true]]) {
      await client.query('begin')
      await client.query(`select * from purge_vid(false, ${at})`)
      const r = (await client.query(`select buyer_erased_at is not null e from orders where id=$1`, [target])).rows[0]
      await client.query('rollback')
      ok(r.e === erased, `årsskiftet: köp från ${Y8 + 1} ${erased ? 'raderas' : 'är kvar'} ${label}`, r)
    }
  } finally { client.release() }
  await q(`drop function purge_vid(boolean, timestamptz)`)

  // === Stripe skickar en gammal händelse igen ===
  const hook = (id, type, object) => call('stripe-webhook', { body: { id, type, data: { object } }, headers: { 'stripe-signature': 'x' }, text: true })
  const again = await hook('evt_done_old', 'checkout.session.completed', { id: 'cs_x', client_reference_id: gone.withDoneEvent })
  ok(again.status === 200 && again.body === 'redan hanterad', 'en tömd händelse som skickas igen behandlas inte', again)
  ok((await one(`select payload is null p, attempts from webhook_events where provider_event_id='evt_done_old'`)).p && (await one(`select status from orders where id=$1`, [gone.withDoneEvent])).status === 'expired', 'och ingenting ändras')

  // === Inga mejl, tydliga svar ===
  const mailLog = () => (h.logs().match(/RESEND_API_KEY saknas/g) ?? []).length
  const live = await mkOrder(today, { paid: 'now()' })
  const post = (name, body) => call(name, { token: admin.token, body })
  const ticketsOf = (id) => q(`select id, ticket_code from tickets where order_id=$1 order by id`, [id])
  const target2 = await mkEvent(`now() + interval '20 days'`)
  for (const [name, body] of [
    ['admin-resend-tickets', { order_id: gone.lastMinute }],
    ['admin-resend-tickets', { order_id: gone.lastMinute, to: 'ny@example.com' }],
    ['admin-move-order', { order_id: gone.lastMinute, target_event_id: target2.id }],
    ['admin-split-order', { order_id: gone.lastMinute, ticket_ids: [(await ticketsOf(gone.lastMinute))[0].id] }],
  ]) {
    const r = await post(name, body)
    ok(r.status === 409 && r.body.code === 'buyer_erased' && /^Köparens uppgifter är raderade\. /.test(r.body.error), `${name}${body.to ? ' till en annan adress' : ''}: nekas på svenska`, r)
  }
  ok((await one(`select claim_confirmation_email($1,true) c`, [gone.lastMinute])).c === false, 'databasens spärr nekar också')
  // Delningen direkt i databasen, som när gallringen hinner före.
  const raced = (await one(`select * from split_paid_order($1,$2,$3,null)`, [gone.lastMinute, [(await ticketsOf(gone.lastMinute))[0].id], A]))
  const child = await one(`select buyer_erased_at is not null erased, claim_confirmation_email(id,true) c from orders where id=$1`, [raced.new_order_id])
  ok(raced.outcome === 'split' && child.erased && !child.c, 'en del av ett raderat köp räknas också som raderad', { raced, child })
  await q(`update orders set paid_at=now()-interval '1 hour', confirmation_email_sent_at=null where id=$1`, [gone.noPaidAt])
  const retry = await call('retry-confirmation-emails', { token: CRON, body: {} })
  const attempts = await one(`select confirmation_email_attempts a, confirmation_email_sent_at s from orders where id=$1`, [gone.noPaidAt])
  ok(retry.status === 200 && attempts.a === 0 && !attempts.s, 'automatiskt nytt försök hoppar över raderade', attempts)
  await q(`update orders set paid_at=null where id=$1`, [gone.noPaidAt])
  const stuck = await call('admin-list-stuck-emails', { token: admin.token })
  ok(stuck.status === 200 && stuck.body.orders.length > 0 && !stuck.body.orders.some((o) => byId[o.order_id]?.buyer_erased_at), 'listan över fastnade mejl visar inte raderade')
  await sleep(500)
  const mailsMid = mailLog()

  const refund = (id, pi) => hook(id, 'charge.refunded', { id: `ch_${id}`, payment_intent: pi, amount: 12000, amount_refunded: 12000 })
  ok((await refund('evt_ref_1', 'pi_sen')).status === 200 && (await one(`select status from orders where id=$1`, [gone.refundLater])).status === 'cancelled', 'återbetalning av raderat köp avbokar som vanligt')
  await sleep(1000)
  ok(mailLog() === mailsMid, 'och skickar inget mejl')
  const liveRefund = await mkOrder(today, { paid: 'now()', extra: { stripe_payment_intent_id: 'pi_ny' } })
  await refund('evt_ref_2', 'pi_ny')
  for (let i = 0; i < 20 && mailLog() === mailsMid; i++) await sleep(200)
  ok(mailLog() === mailsMid + 1 && (await one(`select status from orders where id=$1`, [liveRefund])).status === 'cancelled', 'en vanlig återbetalning mejlar som förut')
  const resent = await post('admin-resend-tickets', { order_id: live })
  ok(resent.status === 200 && mailLog() > mailsMid + 1, 'en vanlig order går att skicka igen som förut', resent)

  // === Admin och biljettsidan ===
  const list = (await call(`admin-event-tickets?event_id=${oldEvent.id}`, { token: admin.token })).body
  const erasedRow = list.orders.find((o) => o.id === gone.lastMinute), keptRow = list.orders.find((o) => o.id === kept['köp 00.30 på nyårsdagen'])
  ok(erasedRow.buyer_name === 'Raderad' && erasedRow.buyer_email === '' && erasedRow.buyer_erased === true && !('buyer_erased_at' in erasedRow), 'eventsidan: Raderad, utan adress', erasedRow)
  ok(keptRow.buyer_name === 'Anna Köpare' && keptRow.buyer_email === 'anna@example.com' && keptRow.buyer_erased === false, 'eventsidan: andra köp som förut')
  const recent = (await call('admin-recent-orders?q=raderad', { token: admin.token })).body
  ok(recent.orders.length > 0 && recent.orders.every((o) => o.buyer_name === 'Raderad' && o.buyer_email === ''), 'senaste ordrar: Raderad, utan adress')
  const related = (await call(`order-status?order_id=${gone.lastMinute}`)).body
  ok(related.status === 'paid' && !JSON.stringify(related).includes(gone.splitPart) && !JSON.stringify(related).includes((await ticketsOf(gone.splitPart))[0].ticket_code), 'biljettsidan visar inte en annan raderad dels biljetter', related)

  // === Skannern: en raderad biljett till dagens föreställning ===
  await q(`update orders set buyer_name='Raderad', buyer_email='raderad-x@raderad.invalid', buyer_erased_at=now() where id=$1`, [live])
  await q(`update tickets set holder_name='Raderad' where order_id=$1`, [live])
  const code = await call('admin-scanner-access', { token: admin.token, body: { action: 'create', date_from: today0, date_to: null } })
  const phone = await call('scanner-connect', { body: { code: code.body.code, device_name: 'Entré' }, headers: { 'cf-connecting-ip': '198.51.100.1' } })
  const scan = await call('scan-ticket', { token: phone.body.token, body: { ticket_code: (await ticketsOf(live))[0].ticket_code, event_id: today.id, device: 'Entré' } })
  ok(scan.status === 200 && scan.body.result === 'ok', 'QR-koden fungerar som förut', scan)

  // === Adminsidan i webbläsare ===
  vite = spawn(join(repo, 'node_modules/.bin/vite'), ['--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repo, env: { ...process.env, VITE_SUPABASE_URL: h.url, VITE_SUPABASE_ANON_KEY: jwt({ role: 'anon' }), VITE_SENTRY_DSN: '' }, stdio: 'ignore' })
  const web = `http://127.0.0.1:${WEB_PORT}`
  for (let i = 0; i < 60; i++) { if (await fetch(web).then((r) => r.ok, () => false)) break; await sleep(250) }
  browser = await chromium.launch()
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2, acceptDownloads: true })
  await context.route((u) => u.hostname !== '127.0.0.1', (route) => route.abort())
  await context.addInitScript((s) => localStorage.setItem('sb-127-auth-token', s), JSON.stringify({ access_token: admin.token, refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: admin.exp, user: { id: admin.id, aud: 'authenticated', email: 'test@example.com' } }))
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))
  await page.goto(`${web}/#/admin/event/${oldEvent.id}`)
  const tab = page.getByRole('button', { name: /Ordrar/ }).or(page.getByRole('tab', { name: /Ordrar/ })).first()
  if (await tab.count()) await tab.click()
  const row = (id) => page.locator('tr', { hasText: id })
  await row(gone.lastMinute).waitFor()
  const erasedText = await row(gone.lastMinute).innerText(), keptText = await row(kept['köp 00.30 på nyårsdagen']).innerText()
  ok(/Raderad/.test(erasedText) && !/invalid|Skicka biljetter igen|Flytta|Dela\b/.test(erasedText) && /Avboka order/.test(erasedText), 'webben: raderat köp visar Raderad och bara Avboka', erasedText)
  ok(/Skicka biljetter igen/.test(keptText) && /Flytta/.test(keptText), 'webben: andra köp har alla val kvar')
  if (process.env.OUT_DIR) await page.screenshot({ path: join(process.env.OUT_DIR, 'raderad-order.png'), fullPage: true })
  // Köparlistan på Översikt, med sökning och CSV.
  await q(`update events set title='Gamla showen' where id=$1`, [oldEvent.id])
  await page.goto(`${web}/#/admin/dashboard`)
  await page.locator('.dash-event-card', { hasText: 'Gamla showen' }).click()
  await page.getByPlaceholder('Sök namn eller e-post…').fill('raderad')
  await page.locator('li p', { hasText: 'Raderad' }).first().waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Exportera CSV' }).click()])
  const csv = readFileSync(await download.path(), 'utf8')
  ok(/^Raderad;;;1;/m.test(csv) && /^Anna;Köpare;anna@example\.com;1;/m.test(csv) && !/invalid/.test(csv), 'webben: köparlistans CSV visar Raderad utan adress', csv)
  ok(pageErrors.length === 0, 'webben: inga skriptfel', pageErrors)

  // === Nattjobbet och rollbacken ===
  ok((await q(`select 1 from cron.job where jobname='purge-personal-data'`)).length === 0, 'migrationen slår inte på nattjobbet')
  await q(readFileSync(join(repo, 'scripts/sql/enable-purge-cron.sql'), 'utf8'))
  const job = await one(`select schedule, command from cron.job where jobname='purge-personal-data'`)
  await q(job.command)
  ok(job.schedule === '47 2 * * *' && /\(false\)/.test(job.command), 'nattjobbets kommando går att köra', job)
  const rollback = readFileSync(join(repo, 'supabase/rollbacks/20261225180000_purge_personal_data_rollback.sql'), 'utf8')
  const refused = await q(rollback).then(() => null, (e) => e.message)
  await q('rollback')
  ok(/raderade uppgifter/.test(refused ?? ''), 'rollbacken stannar när uppgifter redan är raderade', refused)
  await q(`update orders set buyer_erased_at=null`)
  await q(rollback)
  const after = await one(`select to_regclass('purge_log') t, to_regproc('purge_personal_data') f, (select count(*)::int from information_schema.columns where column_name='buyer_erased_at') c, (select count(*)::int from cron.job where jobname='purge-personal-data') j`)
  ok(!after.t && !after.f && after.c === 0 && after.j === 0, 'rollbacken tar bort allt', after)
  await q(readFileSync(join(repo, 'supabase/migrations/20261225180000_purge_personal_data.sql'), 'utf8'))
  ok((await one(`select to_regproc('purge_personal_data') f`)).f !== null, 'migrationen går att köra igen efter rollback')
} catch (e) {
  console.error(e)
  failures++
} finally {
  await browser?.close()
  vite?.kill()
  h.cleanup()
}
console.log(failures ? `\n${failures} fel` : '\nAllt OK')
process.exit(failures ? 1 : 0)
