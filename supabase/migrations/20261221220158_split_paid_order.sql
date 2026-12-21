-- Dela en betald order i två (2026-12, "dela ordrar i admin").
--
-- Bakgrund: flytten (move_paid_order, 20261109010000) flyttar alltid HELA
-- ordern. En köpare med två biljetter som vill gå på olika speltider gick
-- därför inte att hjälpa från admin. Delningen bryter ut valda biljetter
-- till en NY order, som sedan kan flyttas som vanligt - eller flyttas
-- direkt i samma anrop (p_target_event_id).
--
-- Beslut:
--   * Biljetterna väljs en och en (p_ticket_ids). Bara giltiga biljetter
--     ('valid') kan brytas ut - incheckade och makulerade aldrig.
--   * Minst en biljett (giltig eller incheckad) måste bli kvar på
--     ursprungsordern. Hela ordern "delas" inte - då är det en flytt.
--   * Pris och moms följer med orderraden ORÖRDA (snapshot från köpet),
--     så exporten (export-sales läser order_items) ger exakt samma summor
--     före och efter. total_ore, discount_amount_ore och plattformsavgiften
--     delas så att summan av de två ordrarna = ursprungsorderns värden.
--   * Stripe-kopplingen (stripe_session_id, stripe_payment_intent_id)
--     stannar på ursprungsordern. refundLookup slår upp EN order per
--     payment intent - två rader med samma id skulle få uppslaget att
--     fela. Den nya ordern pekar i stället på ursprungsordern via
--     split_from_order_id, och stripe-webhook avbokar de utbrutna delarna
--     när hela betalningen återbetalas.
--   * split_from_order_id pekar alltid på ROTEN (ordern med betalningen),
--     även när en redan utbruten del delas igen. Då räcker ett uppslag
--     vid återbetalning.
--   * Biljetterna behåller sina koder - de byter bara order. Bara om
--     delen flyttas till en annan speltid (p_target_event_id) makuleras
--     de och ersätts av nya, exakt som vid en vanlig flytt.
--   * Kapaciteten ändras inte av själva delningen (samma speltid). En
--     flytt i samma anrop sköts helt av move_paid_order.
--   * Allt sker i EN transaktion. Misslyckas flytten (fullt, fel
--     biljettyper ...) rullas även delningen tillbaka - admin får aldrig
--     en halvgjord delning.
--   * Gratisbiljettsregeln (högst två gratisbiljetter per betald, ingen
--     gratisbiljett utan betald) kontrolleras i edge-funktionen
--     (admin-split-order) med samma checkFreeTicketLimit som köpet.
--
-- Utfall (outcome):
--   'split'          - klart; new_order_id och tickets (den nya orderns
--                      giltiga biljetter) är satta
--   'not_found'      - ordern finns inte, är inte betald, är arkiverad
--                      eller tillhör en annan arrangör
--   'no_tickets'     - inga biljetter valda
--   'invalid_tickets'- någon vald biljett finns inte på ordern eller är
--                      inte giltig (incheckad/makulerad)
--   'all_tickets'    - ingen biljett skulle bli kvar på ursprungsordern
--   'inconsistent'   - orderrader och biljetter stämmer inte överens
--                      (äldre order utan order_items e.d.) - delas inte
--   'move_<utfall>'  - delningen gick, men flytten i samma anrop gick inte
--                      (se move_paid_order) - ALLT är tillbakarullat
begin;

alter table orders
  add column if not exists split_from_order_id uuid references orders(id);
create index if not exists orders_split_from_order_id_idx
  on orders(split_from_order_id) where split_from_order_id is not null;

comment on column orders.split_from_order_id is
  'Satt på en order som brutits ut ur en annan (split_paid_order). Pekar alltid på roten: ordern som har Stripe-betalningen. Null för vanliga köp.';

create table if not exists order_splits (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id),
  new_order_id uuid not null references orders(id),
  ticket_qty int not null,
  split_by uuid,
  split_at timestamptz not null default now()
);
create index if not exists order_splits_order_id_idx on order_splits(order_id);
alter table order_splits enable row level security;
-- Inga policies: bara service role (edge-funktionerna) läser och skriver,
-- samma modell som order_moves.

create or replace function split_paid_order(
  p_order_id uuid,
  p_ticket_ids uuid[],
  p_organizer_id uuid,
  p_split_by uuid,
  p_new_buyer_name text default null,
  p_new_buyer_email text default null,
  p_target_event_id uuid default null,
  p_ticket_codes text[] default null
)
returns table(outcome text, new_order_id uuid, tickets jsonb)
language plpgsql
set search_path = public
as $$
#variable_conflict use_column
declare
  v_order record;
  v_organizer_id uuid;
  v_ids uuid[];
  v_n int;
  v_valid int;
  v_remaining int;
  v_mismatch int;
  v_new uuid := gen_random_uuid();
  v_type record;
  v_item record;
  v_left int;
  v_take int;
  v_new_total int;
  v_new_list int;
  v_new_qty int;
  v_total_qty int;
  v_new_discount int;
  v_new_fee int;
  v_new_fee_vat int;
  v_move record;
begin
  -- Låser ordern så att en samtidig flytt, avbokning eller delning inte
  -- kan krocka (move_paid_order och cancel_paid_order låser samma rad).
  select o.id, o.event_id, o.status, o.archived_at, o.buyer_name, o.buyer_email,
         o.created_at, o.expires_at, o.paid_at, o.discount_code_id,
         o.discount_amount_ore, o.total_ore, o.platform_fee_ore, o.platform_fee_vat_ore,
         o.terms_accepted_at, o.terms_url, o.terms_version, o.split_from_order_id
    into v_order
    from orders o
   where o.id = p_order_id
   for update;

  if v_order.id is null or v_order.status <> 'paid' or v_order.archived_at is not null then
    outcome := 'not_found'; return next; return;
  end if;

  select e.organizer_id into v_organizer_id from events e where e.id = v_order.event_id;
  if v_organizer_id is distinct from p_organizer_id then
    outcome := 'not_found'; return next; return;
  end if;

  select coalesce(array_agg(distinct x), '{}') into v_ids from unnest(p_ticket_ids) as x;
  v_n := coalesce(array_length(v_ids, 1), 0);
  if v_n = 0 then
    outcome := 'no_tickets'; return next; return;
  end if;

  select count(*) into v_valid
    from tickets t
   where t.id = any(v_ids) and t.order_id = p_order_id and t.status = 'valid';
  if v_valid <> v_n then
    outcome := 'invalid_tickets'; return next; return;
  end if;

  select count(*) into v_remaining
    from tickets t
   where t.order_id = p_order_id and t.status <> 'void' and not (t.id = any(v_ids));
  if v_remaining = 0 then
    outcome := 'all_tickets'; return next; return;
  end if;

  -- Orderraderna måste stämma med biljetterna per biljettyp (en icke-
  -- makulerad biljett per köpt plats), och total_ore måste finnas.
  -- Annars vet vi inte vilket pris en biljett hör till - då delas inte.
  select count(*) into v_mismatch
    from (
      select t.ticket_type_id, count(*)::int as n
        from tickets t
       where t.order_id = p_order_id and t.status <> 'void'
       group by t.ticket_type_id
    ) tk
    full join (
      select oi.ticket_type_id, sum(oi.qty)::int as n
        from order_items oi
       where oi.order_id = p_order_id
       group by oi.ticket_type_id
    ) it on it.ticket_type_id = tk.ticket_type_id
   where tk.n is distinct from it.n;
  if v_mismatch > 0 or v_order.total_ore is null then
    outcome := 'inconsistent'; return next; return;
  end if;

  begin
    -- Den nya ordern: samma köp (betaldatum, villkor, rabattkod), ingen
    -- egen Stripe-koppling. Summorna sätts när raderna är flyttade.
    insert into orders (
      id, event_id, buyer_name, buyer_email, status, created_at, expires_at, paid_at,
      discount_code_id, discount_amount_ore, total_ore, platform_fee_ore, platform_fee_vat_ore,
      terms_accepted_at, terms_url, terms_version, split_from_order_id
    ) values (
      v_new, v_order.event_id,
      coalesce(nullif(trim(p_new_buyer_name), ''), v_order.buyer_name),
      coalesce(nullif(trim(p_new_buyer_email), ''), v_order.buyer_email),
      'paid', v_order.created_at, v_order.expires_at, v_order.paid_at,
      v_order.discount_code_id, 0, 0,
      case when v_order.platform_fee_ore is null then null else 0 end,
      case when v_order.platform_fee_vat_ore is null then null else 0 end,
      v_order.terms_accepted_at, v_order.terms_url, v_order.terms_version,
      coalesce(v_order.split_from_order_id, v_order.id)
    );

    -- Orderrader: för varje biljettyp flyttas lika många platser som
    -- valda biljetter, med orderradens eget pris/moms (snapshot).
    for v_type in
      select t.ticket_type_id, count(*)::int as n
        from tickets t
       where t.id = any(v_ids)
       group by t.ticket_type_id
    loop
      v_left := v_type.n;
      for v_item in
        select oi.id, oi.qty, oi.unit_price_ore, oi.vat_rate, oi.list_price_ore
          from order_items oi
         where oi.order_id = p_order_id and oi.ticket_type_id = v_type.ticket_type_id
         order by oi.id
         for update
      loop
        exit when v_left = 0;
        v_take := least(v_left, v_item.qty);
        insert into order_items (order_id, ticket_type_id, qty, unit_price_ore, vat_rate, list_price_ore)
        values (v_new, v_type.ticket_type_id, v_take, v_item.unit_price_ore, v_item.vat_rate, v_item.list_price_ore);
        if v_take = v_item.qty then
          delete from order_items where id = v_item.id;
        else
          update order_items set qty = qty - v_take where id = v_item.id;
        end if;
        v_left := v_left - v_take;
      end loop;
      if v_left > 0 then
        -- Kan inte hända efter kontrollen ovan, men hellre ett fel än en
        -- order med fler biljetter än betalda platser.
        raise exception 'split_paid_order: orderraderna räcker inte för biljettypen % (order %)',
          v_type.ticket_type_id, p_order_id;
      end if;
    end loop;

    select coalesce(sum(oi.qty * oi.unit_price_ore), 0)::int,
           coalesce(sum(oi.qty * coalesce(oi.list_price_ore, oi.unit_price_ore)), 0)::int,
           coalesce(sum(oi.qty), 0)::int
      into v_new_total, v_new_list, v_new_qty
      from order_items oi
     where oi.order_id = v_new;
    v_total_qty := v_new_qty + v_remaining;

    -- Rabatten: den nya delens andel (listpris minus betalt pris), aldrig
    -- mer än ordern hade.
    v_new_discount := least(coalesce(v_order.discount_amount_ore, 0), greatest(0, v_new_list - v_new_total));

    -- Plattformsavgiften delas i proportion mot beloppet (gratisorder:
    -- mot antalet biljetter), så att summan av delarna är oförändrad.
    if v_order.total_ore > 0 then
      v_new_fee := round(coalesce(v_order.platform_fee_ore, 0)::numeric * v_new_total / v_order.total_ore);
      v_new_fee_vat := round(coalesce(v_order.platform_fee_vat_ore, 0)::numeric * v_new_total / v_order.total_ore);
    else
      v_new_fee := round(coalesce(v_order.platform_fee_ore, 0)::numeric * v_new_qty / v_total_qty);
      v_new_fee_vat := round(coalesce(v_order.platform_fee_vat_ore, 0)::numeric * v_new_qty / v_total_qty);
    end if;

    update orders
       set total_ore = v_new_total,
           discount_amount_ore = v_new_discount,
           platform_fee_ore = case when platform_fee_ore is null then null else v_new_fee end,
           platform_fee_vat_ore = case when platform_fee_vat_ore is null then null else v_new_fee_vat end
     where id = v_new;

    update orders
       set total_ore = total_ore - v_new_total,
           discount_amount_ore = discount_amount_ore - v_new_discount,
           platform_fee_ore = case when platform_fee_ore is null then null else platform_fee_ore - v_new_fee end,
           platform_fee_vat_ore = case when platform_fee_vat_ore is null then null else platform_fee_vat_ore - v_new_fee_vat end
     where id = p_order_id;

    -- Biljetterna byter order (samma koder). Ny mottagare -> nytt namn
    -- på biljetten (det som skannern visar).
    update tickets
       set order_id = v_new,
           holder_name = coalesce(nullif(trim(p_new_buyer_name), ''), holder_name)
     where id = any(v_ids);

    insert into order_splits (order_id, new_order_id, ticket_qty, split_by)
    values (p_order_id, v_new, v_n, p_split_by);

    -- Flytt i samma anrop: exakt samma regler och kapacitetshantering som
    -- en vanlig flytt. Går den inte rullas hela blocket tillbaka.
    if p_target_event_id is not null then
      select * into v_move
        from move_paid_order(v_new, p_target_event_id, p_organizer_id, p_ticket_codes, p_split_by);
      if v_move.outcome <> 'moved' then
        raise exception using errcode = 'SPL01', message = v_move.outcome;
      end if;
    end if;
  exception when sqlstate 'SPL01' then
    outcome := 'move_' || sqlerrm;
    return next;
    return;
  end;

  outcome := 'split';
  new_order_id := v_new;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', t.id, 'ticket_code', t.ticket_code, 'ticket_type_id', t.ticket_type_id)), '[]'::jsonb)
    into tickets
    from tickets t
   where t.order_id = v_new and t.status = 'valid';
  return next;
end;
$$;

revoke all on function split_paid_order(uuid, uuid[], uuid, uuid, text, text, uuid, text[]) from public;
revoke all on function split_paid_order(uuid, uuid[], uuid, uuid, text, text, uuid, text[]) from anon;
revoke all on function split_paid_order(uuid, uuid[], uuid, uuid, text, text, uuid, text[]) from authenticated;
grant execute on function split_paid_order(uuid, uuid[], uuid, uuid, text, text, uuid, text[]) to service_role;

commit;
