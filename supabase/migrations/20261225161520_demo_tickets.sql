-- Demobiljetter för Apples granskare (Rideau 2.0, fas 4, 2026-12-25).
--
-- Fem biljetter i tre påhittade ordrar på ett demoevent: en grupp på tre,
-- en enkel och en som redan är incheckad. De skapas och återställs av
-- edge-funktionen admin-demo-tickets, bara för arrangörer med is_demo.
--
-- En demoorder måste ha status 'paid', annars släpper skannern inte in
-- biljetten. Därför märks den med orders.demo_kind, och databasen ser till
-- att märkningen inte går att kringgå:
--   * aldrig pengar: total 0, ingen avgift, inget Stripe-id, inget paid_at
--   * kan inte avbokas, flyttas eller delas
--   * bara på event hos en arrangör med is_demo
--   * inget biljettmejl kan skickas (claim_confirmation_email)
--   * räknas inte i core_event_stats
-- Platserna i events.sold_count och ticket_types.sold_count rörs aldrig.
--
-- Bara tillägg: vanliga ordrar har demo_kind null och påverkas inte. De
-- funktioner som redan är deployade fungerar oförändrat. Kör migrationen
-- FÖRE deploy av funktionerna, som filtrerar på demo_kind.
--
-- Rollback: supabase/rollbacks/20261225161520_demo_tickets_rollback.sql

begin;

-- === 1. Märkningen ===

alter table orders
  add column demo_kind text,
  add constraint orders_demo_kind_check
    check (demo_kind in ('group', 'single', 'checked_in')),
  add constraint orders_demo_no_money_check
    check (demo_kind is null or (
      status = 'paid'
      and paid_at is null
      and total_ore is not distinct from 0
      and platform_fee_ore is null
      and stripe_session_id is null
      and stripe_payment_intent_id is null
      and confirmation_email_sent_at is null
      and split_from_order_id is null
    ));

comment on column orders.demo_kind is
  'Satt på demobiljetter för Apples granskare (admin-demo-tickets). Null för alla riktiga köp. Räknas aldrig som försäljning.';

create unique index orders_demo_kind_idx on orders(event_id, demo_kind) where demo_kind is not null;

create function guard_demo_orders()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'demo_order_locked';
  end if;
  if new.demo_kind is not null and not exists (
    select 1 from events e join organizers o on o.id = e.organizer_id
     where e.id = new.event_id and o.is_demo
  ) then
    raise exception 'not_demo_event';
  end if;
  if exists (select 1 from orders where id = new.split_from_order_id and demo_kind is not null) then
    raise exception 'demo_order_locked';
  end if;
  return new;
end;
$$;

-- WHEN gör att vanliga köp inte ens anropar funktionen.
create trigger guard_demo_orders_insert before insert on orders
  for each row when (new.demo_kind is not null or new.split_from_order_id is not null)
  execute function guard_demo_orders();
create trigger guard_demo_orders_update before update on orders
  for each row when (old.demo_kind is distinct from new.demo_kind
    or (old.demo_kind is not null and old.event_id is distinct from new.event_id))
  execute function guard_demo_orders();

-- === 2. Utgångsläget ===

-- Skapar de fem biljetterna, eller återställer dem om de redan finns.
-- Rör bara biljetter i ordrar med demo_kind på det angivna eventet.
-- p_ticket_codes används bara när biljetterna skapas.
-- Svar: 'created', 'reset' eller varför det inte gick.
create function prepare_demo_tickets(p_event_id uuid, p_ticket_codes text[])
returns text
language plpgsql
set search_path = public
as $$
declare
  v_types uuid[];
  v_order uuid;
  v_kind text;
  v_code int := 0;
begin
  -- Låset gör att två samtidiga klick inte krockar.
  perform 1 from events e join organizers o on o.id = e.organizer_id
   where e.id = p_event_id and o.is_demo
   for update of e;
  if not found then return 'not_demo_event'; end if;

  if exists (select 1 from orders where event_id = p_event_id and demo_kind is not null) then
    delete from ticket_scans s using tickets t, orders o
     where s.ticket_id = t.id and t.order_id = o.id
       and o.event_id = p_event_id and o.demo_kind is not null;
    update tickets t
       set status = case when o.demo_kind = 'checked_in' then 'checked_in' else 'valid' end,
           checked_in_at = case when o.demo_kind = 'checked_in' then now() end,
           checked_in_by = case when o.demo_kind = 'checked_in' then 'Demo' end
      from orders o
     where t.order_id = o.id
       and o.event_id = p_event_id and o.demo_kind is not null;
    return 'reset';
  end if;

  if not exists (select 1 from events where id = p_event_id and status = 'published' and archived_at is null) then
    return 'not_published';
  end if;
  select array_agg(id order by sort_order, created_at, id) into v_types
    from ticket_types where event_id = p_event_id;
  if coalesce(cardinality(v_types), 0) < 2 then return 'needs_two_types'; end if;
  if coalesce(cardinality(p_ticket_codes), 0) <> 5 then
    raise exception 'prepare_demo_tickets: fem biljettkoder krävs';
  end if;

  foreach v_kind in array array['group', 'single', 'checked_in'] loop
    insert into orders (event_id, buyer_name, buyer_email, status, total_ore, demo_kind)
    values (p_event_id, 'Demo', 'demo@demo.invalid', 'paid', 0, v_kind)
    returning id into v_order;

    -- Listpriset behövs för att skannern ska visa rätt biljettyp. Priset
    -- som räknas (unit_price_ore) är alltid 0.
    insert into order_items (order_id, ticket_type_id, qty, unit_price_ore, vat_rate, list_price_ore)
    select v_order, tt.id, x.qty, 0, tt.vat_rate, tt.price_ore
      from (values (v_types[1], case when v_kind = 'group' then 2 else 1 end),
                   (v_types[2], case when v_kind = 'group' then 1 else 0 end)) x(type_id, qty)
      join ticket_types tt on tt.id = x.type_id
     where x.qty > 0;

    for i in 1..case when v_kind = 'group' then 3 else 1 end loop
      v_code := v_code + 1;
      insert into tickets (order_id, event_id, ticket_type_id, ticket_code, holder_name, status, checked_in_at, checked_in_by)
      values (
        v_order, p_event_id, v_types[case when i = 3 then 2 else 1 end], p_ticket_codes[v_code],
        case v_kind when 'group' then 'Demo Group' when 'single' then 'Demo Single' else 'Demo Checked In' end,
        case when v_kind = 'checked_in' then 'checked_in' else 'valid' end,
        case when v_kind = 'checked_in' then now() end,
        case when v_kind = 'checked_in' then 'Demo' end
      );
    end loop;
  end loop;
  return 'created';
end;
$$;

revoke all on function prepare_demo_tickets(uuid, text[]) from public, anon, authenticated;
grant execute on function prepare_demo_tickets(uuid, text[]) to service_role;
revoke all on function guard_demo_orders() from public, anon, authenticated;

-- === 3. Inget biljettmejl ===

-- Som i 20261013020000, med raden "demo_kind is null". Alla biljettmejl
-- måste först få ett kvitto härifrån, även manuella utskick.
create or replace function claim_confirmation_email(p_order_id uuid, p_force boolean default false)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  update orders
     set confirmation_email_claimed_at = now(),
         confirmation_email_attempts = confirmation_email_attempts + case when p_force then 0 else 1 end
   where id = p_order_id
     and demo_kind is null
     and (p_force or confirmation_email_sent_at is null)
     and (confirmation_email_claimed_at is null or confirmation_email_claimed_at < now() - interval '2 minutes')
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

revoke all on function claim_confirmation_email(uuid, boolean) from public;
revoke all on function claim_confirmation_email(uuid, boolean) from anon;
revoke all on function claim_confirmation_email(uuid, boolean) from authenticated;
grant execute on function claim_confirmation_email(uuid, boolean) to service_role;

-- === 4. Statistiken till CORE ===

-- Som i 20261013040000, med "demo_kind is null" i varje delfråga.
create or replace function core_event_stats(p_organizer_id uuid)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_result jsonb;
begin
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'event_id', e.id,
      'slug', e.slug,
      'title', e.title,
      'starts_at', e.starts_at,
      'status', e.status,
      'capacity', e.capacity,
      'sold', coalesce(tix.sold, 0),
      'checked_in', coalesce(tix.checked_in, 0),
      'revenue_ore', coalesce(rev.revenue_ore, 0),
      'by_ticket_type', coalesce(btt.rows, '[]'::jsonb),
      'by_day', coalesce(bd.rows, '[]'::jsonb)
    )
    order by e.starts_at nulls last, e.title
  ), '[]'::jsonb)
  into v_result
  from events e
  left join lateral (
    select
      count(*) filter (where t.status in ('valid', 'checked_in')) as sold,
      count(*) filter (where t.status = 'checked_in') as checked_in
    from tickets t
    join orders o on o.id = t.order_id
    where t.event_id = e.id
      and o.status = 'paid'
      and coalesce(o.archived_reason, '') <> 'test'
      and o.demo_kind is null
  ) tix on true
  left join lateral (
    select sum(oi.unit_price_ore * oi.qty) as revenue_ore
    from order_items oi
    join orders o on o.id = oi.order_id
    where o.event_id = e.id
      and o.status = 'paid'
      and coalesce(o.archived_reason, '') <> 'test'
      and o.demo_kind is null
  ) rev on true
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('name', tt.name, 'sold', coalesce(s.sold, 0), 'revenue_ore', coalesce(r.revenue_ore, 0))
      order by tt.sort_order, tt.name
    ) as rows
    from ticket_types tt
    left join lateral (
      select count(*) as sold
      from tickets t
      join orders o on o.id = t.order_id
      where t.ticket_type_id = tt.id
        and t.status in ('valid', 'checked_in')
        and o.status = 'paid'
        and coalesce(o.archived_reason, '') <> 'test'
        and o.demo_kind is null
    ) s on true
    left join lateral (
      select sum(oi.unit_price_ore * oi.qty) as revenue_ore
      from order_items oi
      join orders o on o.id = oi.order_id
      where oi.ticket_type_id = tt.id
        and o.status = 'paid'
        and coalesce(o.archived_reason, '') <> 'test'
        and o.demo_kind is null
    ) r on true
    where tt.event_id = e.id
  ) btt on true
  left join lateral (
    select jsonb_agg(
      jsonb_build_object('date', to_char(d.day, 'YYYY-MM-DD'), 'tickets', d.tickets, 'revenue_ore', d.revenue_ore)
      order by d.day
    ) as rows
    from (
      select
        (o.paid_at at time zone 'Europe/Stockholm')::date as day,
        -- order_items.qty = antal biljetter för RADEN - motsvarar
        -- exakt tickets-antalet för en status='paid'-order, eftersom
        -- enskilda biljetter ALDRIG voidas utan att HELA ordern
        -- avbokas samtidigt (se undersökning 1 ovan) - alltså ingen
        -- avvikelse mot "sold" för ordrar som når hit.
        sum(oi.qty) as tickets,
        sum(oi.unit_price_ore * oi.qty) as revenue_ore
      from order_items oi
      join orders o on o.id = oi.order_id
      where o.event_id = e.id
        and o.status = 'paid'
        and coalesce(o.archived_reason, '') <> 'test'
        and o.demo_kind is null
      group by (o.paid_at at time zone 'Europe/Stockholm')::date
    ) d
  ) bd on true
  where e.organizer_id = p_organizer_id
    and e.archived_at is null;

  return coalesce(v_result, '[]'::jsonb);
end;
$$;

revoke all on function core_event_stats(uuid) from public;
revoke all on function core_event_stats(uuid) from anon;
revoke all on function core_event_stats(uuid) from authenticated;
grant execute on function core_event_stats(uuid) to service_role;

notify pgrst, 'reload schema';

commit;
