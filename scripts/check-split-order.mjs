// Dela order (2026-12): kör databasfunktionen split_paid_order (och
// move_paid_order, som den anropar vid flytt) mot en riktig Postgres i
// minnet (PGlite) och prövar varje utfall. Samma upplägg som
// check-move-order.mjs.
//
// Kör (PGlite är inget beroende i projektet, installeras tillfälligt):
//   npm i --no-save @electric-sql/pglite@0.2.17 && node scripts/check-split-order.mjs
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const repo = fileURLToPath(new URL('..', import.meta.url))
const db = new PGlite()
const cartSql = readFileSync(`${repo}/supabase/migrations/20260106000100_order_items_cart.sql`, 'utf8')
const fnStart = cartSql.indexOf('create or replace function reserve_shared_capacity_multi')
const fnEnd = cartSql.indexOf('$$;', cartSql.indexOf('create or replace function release_shared_capacity_multi')) + 3
await db.exec(`
create role anon; create role authenticated; create role service_role;
create table organizers (id uuid primary key default gen_random_uuid(), name text);
create table events (id uuid primary key default gen_random_uuid(), organizer_id uuid references organizers(id), title text not null, venue text, starts_at timestamptz, status text not null default 'published', archived_at timestamptz, capacity int not null, sold_count int not null default 0);
create table ticket_types (id uuid primary key default gen_random_uuid(), event_id uuid references events(id), name text not null, price_ore int not null, vat_rate int not null default 6, sold_count int not null default 0, sort_order int not null default 0, created_at timestamptz default now());
create table discount_codes (id uuid primary key default gen_random_uuid(), code text);
create table orders (
  id uuid primary key default gen_random_uuid(), event_id uuid not null references events(id),
  buyer_name text not null, buyer_email text not null, status text not null, archived_at timestamptz,
  created_at timestamptz default now(), expires_at timestamptz, paid_at timestamptz,
  discount_code_id uuid references discount_codes(id), discount_amount_ore int not null default 0 check (discount_amount_ore >= 0),
  total_ore int, platform_fee_ore int, platform_fee_vat_ore int,
  terms_accepted_at timestamptz, terms_url text, terms_version int,
  stripe_session_id text unique, stripe_payment_intent_id text
);
create table order_items (id uuid primary key default gen_random_uuid(), order_id uuid not null references orders(id), ticket_type_id uuid not null references ticket_types(id), qty int not null check (qty > 0), unit_price_ore int not null, vat_rate int not null, list_price_ore int);
create table tickets (id uuid primary key default gen_random_uuid(), order_id uuid not null references orders(id), event_id uuid not null references events(id), ticket_type_id uuid references ticket_types(id), ticket_code text unique not null, holder_name text, status text not null default 'valid');
` + cartSql.slice(fnStart, fnEnd))
await db.exec(readFileSync(`${repo}/supabase/migrations/20261109010000_move_paid_order.sql`, 'utf8'))
await db.exec(readFileSync(`${repo}/supabase/migrations/20261221220158_split_paid_order.sql`, 'utf8'))

let fails = 0
const ok = (cond, label) => { console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`); if (!cond) fails++ }
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0]
const all = async (sql, p = []) => (await db.query(sql, p)).rows

const org = (await one(`insert into organizers(name) values ('SDS') returning id`)).id
const org2 = (await one(`insert into organizers(name) values ('Annan') returning id`)).id
const ev = async (title, cap, sold) => (await one(
  `insert into events(organizer_id,title,venue,capacity,sold_count) values ($1,$2,'Dieselverkstaden',$3,$4) returning id`,
  [org, title, cap, sold])).id
const tt = async (event, name, price, sold = 0) => (await one(`insert into ticket_types(event_id,name,price_ore,sold_count) values ($1,$2,$3,$4) returning id`, [event, name, price, sold])).id

const E1630 = await ev('COLOR ME', 280, 4)
const E1930 = await ev('COLOR ME', 280, 10)
const EFull = await ev('COLOR ME', 280, 280)
const vux = await tt(E1630, 'Vuxna', 20000, 3); const barn = await tt(E1630, 'Barn 0-3 år', 0, 1)
const vux19 = await tt(E1930, 'Vuxna', 20000, 10); await tt(E1930, 'Barn 0-3 år', 0)
await tt(EFull, 'Vuxna', 20000, 280); await tt(EFull, 'Barn 0-3 år', 0)

// En order: 3 Vuxna (rabatt 2000/st från listpris 22000) + 1 gratis barn, med plattformsavgift.
const order = (await one(
  `insert into orders(event_id,buyer_name,buyer_email,status,paid_at,total_ore,discount_amount_ore,platform_fee_ore,platform_fee_vat_ore,stripe_session_id,stripe_payment_intent_id)
   values ($1,'Lisa','lisa@x.se','paid',now(),60000,6000,1200,240,'cs_1','pi_1') returning id`, [E1630])).id
await db.query(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,3,20000,6,22000),($1,$3,1,0,6,0)`, [order, vux, barn])
await db.query(`insert into tickets(order_id,event_id,ticket_type_id,ticket_code,holder_name) values
  ($1,$2,$3,'V1','Lisa'),($1,$2,$3,'V2','Lisa'),($1,$2,$3,'V3','Lisa'),($1,$2,$4,'B1','Lisa')`, [order, E1630, vux, barn])
const tid = async (code) => (await one(`select id from tickets where ticket_code=$1`, [code])).id

const split = (orderId, ids, opts = {}) => one(
  `select * from split_paid_order($1,$2::uuid[],$3,null,$4,$5,$6,$7)`,
  [orderId, ids, opts.org ?? org, opts.name ?? null, opts.email ?? null, opts.target ?? null, opts.codes ?? null])

// --- avvisningar ---
ok((await split(order, [])).outcome === 'no_tickets', 'inga biljetter valda avvisas')
ok((await split(order, [await tid('V1')], { org: org2 })).outcome === 'not_found', 'annan arrangör avvisas som not_found')
ok((await split(order, ['00000000-0000-0000-0000-000000000000'])).outcome === 'invalid_tickets', 'okänd biljett avvisas')
ok((await split(order, [await tid('V1'), await tid('V2'), await tid('V3'), await tid('B1')])).outcome === 'all_tickets', 'alla biljetter avvisas (det är en flytt)')
await db.query(`update tickets set status='checked_in' where ticket_code='V3'`)
ok((await split(order, [await tid('V3')])).outcome === 'invalid_tickets', 'incheckad biljett kan inte brytas ut')
const reset = async () => {
  const parts = (await all(`select id from orders where split_from_order_id=$1`, [order])).map((r) => r.id)
  for (const p of parts) {
    await db.query(`update tickets set order_id=$1 where order_id=$2`, [order, p])
    await db.query(`delete from order_items where order_id=$1`, [p])
    await db.query(`delete from orders where id=$1`, [p])
  }
  await db.query(`delete from order_items where order_id=$1`, [order])
  await db.query(`insert into order_items(order_id,ticket_type_id,qty,unit_price_ore,vat_rate,list_price_ore) values ($1,$2,3,20000,6,22000),($1,$3,1,0,6,0)`, [order, vux, barn])
  await db.query(`update orders set total_ore=60000, discount_amount_ore=6000, platform_fee_ore=1200, platform_fee_vat_ore=240 where id=$1`, [order])
  await db.query(`update tickets set status='valid', holder_name='Lisa' where order_id=$1`, [order])
}
await reset()

// --- gammal order där raderna inte stämmer med biljetterna ---
await db.query(`update order_items set qty=2 where order_id=$1 and ticket_type_id=$2`, [order, vux])
ok((await split(order, [await tid('V1')])).outcome === 'inconsistent', 'orderrader som inte stämmer med biljetterna avvisas')
await reset()

// --- vanlig delning, ny mottagare ---
const r1 = await split(order, [await tid('V1')], { name: 'Kalle', email: 'kalle@x.se' })
ok(r1.outcome === 'split' && r1.new_order_id, 'delning lyckas')
const n1 = await one(`select * from orders where id=$1`, [r1.new_order_id])
const o1 = await one(`select * from orders where id=$1`, [order])
ok(n1.total_ore === 20000 && o1.total_ore === 40000, `beloppet delat (${n1.total_ore} + ${o1.total_ore})`)
ok(n1.discount_amount_ore === 2000 && o1.discount_amount_ore === 4000, 'rabatten delad efter listpris')
ok(n1.platform_fee_ore === 400 && o1.platform_fee_ore === 800 && n1.platform_fee_vat_ore === 80 && o1.platform_fee_vat_ore === 160, 'plattformsavgiften delad proportionellt')
ok(n1.stripe_session_id === null && n1.stripe_payment_intent_id === null && o1.stripe_payment_intent_id === 'pi_1', 'Stripe-kopplingen stannar på ursprungsordern')
ok(n1.split_from_order_id === order, 'nya ordern pekar på roten')
ok(n1.buyer_name === 'Kalle' && n1.buyer_email === 'kalle@x.se' && n1.event_id === E1630 && n1.status === 'paid', 'ny mottagare, samma speltid, betald')
const t1 = await one(`select order_id, holder_name, status, ticket_code from tickets where ticket_code='V1'`)
ok(t1.order_id === r1.new_order_id && t1.holder_name === 'Kalle' && t1.status === 'valid', 'biljetten bytte order och namn, samma kod, fortfarande giltig')
const items1 = await all(`select order_id, qty from order_items where order_id in ($1,$2) and ticket_type_id=$3 order by qty`, [order, r1.new_order_id, vux])
ok(items1.length === 2 && items1[0].qty === 1 && items1[1].qty === 2, 'orderraderna delade (1 + 2 Vuxna)')
const caps1 = await one(`select sold_count from events where id=$1`, [E1630])
ok(caps1.sold_count === 4, 'delning på samma speltid ändrar inte kapaciteten')
ok((await one(`select count(*)::int n from order_splits where order_id=$1`, [order])).n === 1, 'delningen loggad i order_splits')

// Dela den nya delen igen -> bara en biljett, går inte
ok((await split(r1.new_order_id, [await tid('V1')])).outcome === 'all_tickets', 'en enbiljettsorder kan inte delas')

// --- delning + flytt ---
const r2 = await split(order, [await tid('V2')], { target: E1930, codes: ['NEW1'] })
ok(r2.outcome === 'split', 'delning med flytt lyckas')
ok(r2.tickets.length === 1 && r2.tickets[0].ticket_code === 'NEW1', 'den flyttade delen fick en ny biljettkod')
const n2 = await one(`select event_id, total_ore, split_from_order_id from orders where id=$1`, [r2.new_order_id])
ok(n2.event_id === E1930 && n2.total_ore === 20000 && n2.split_from_order_id === order, 'nya delen ligger på 19:30 med rätt belopp och rot')
ok((await one(`select status from tickets where ticket_code='V2'`)).status === 'void', 'gamla koden makulerad')
const caps2 = Object.fromEntries((await all(`select id, sold_count from events where id in ($1,$2)`, [E1630, E1930])).map((x) => [x.id, x.sold_count]))
ok(caps2[E1630] === 3 && caps2[E1930] === 11, `en plats flyttad (16:30 ${caps2[E1630]}, 19:30 ${caps2[E1930]})`)
const tt2 = Object.fromEntries((await all(`select id, sold_count from ticket_types where id in ($1,$2)`, [vux, vux19])).map((x) => [x.id, x.sold_count]))
ok(tt2[vux] === 2 && tt2[vux19] === 11, 'biljettypernas sold_count flyttade')
ok((await one(`select total_ore from orders where id=$1`, [order])).total_ore === 20000, 'ursprungsordern har kvar 1 Vuxen + 1 barn (200 kr)')

// --- misslyckad flytt rullar tillbaka hela delningen ---
const before = await one(`select (select count(*)::int from orders) n_orders, (select total_ore from orders where id=$1) total, (select count(*)::int from order_splits) n_splits`, [order])
const r3 = await split(order, [await tid('B1')], { target: EFull, codes: ['NEW2'] })
ok(r3.outcome === 'move_no_capacity', 'fullt mål ger move_no_capacity')
const r4 = await split(order, [await tid('B1')], { target: E1630, codes: ['NEW3'] })
ok(r4.outcome === 'move_same_event', 'samma speltid som mål ger move_same_event')
const after = await one(`select (select count(*)::int from orders) n_orders, (select total_ore from orders where id=$1) total, (select count(*)::int from order_splits) n_splits`, [order])
ok(JSON.stringify(before) === JSON.stringify(after), 'inget ändrat efter misslyckad flytt (ingen ny order, samma belopp, ingen logg)')
ok((await one(`select order_id from tickets where ticket_code='B1'`)).order_id === order, 'biljetten ligger kvar på ursprungsordern')

let threw = false
try { await split(order, [await tid('B1')], { target: E1930, codes: ['A', 'B'] }) } catch { threw = true }
ok(threw, 'fel antal koder kastar fel (ingen halv delning)')
ok((await one(`select count(*)::int n from orders where split_from_order_id=$1`, [order])).n === 2, 'fortfarande bara två utbrutna delar')

// --- avbokad/arkiverad order ---
await db.query(`update orders set archived_at=now() where id=$1`, [order])
ok((await split(order, [await tid('B1')])).outcome === 'not_found', 'arkiverad order kan inte delas')

console.log(fails ? `\n${fails} FEL` : '\nAlla kontroller godkända.')
process.exit(fails ? 1 : 0)
