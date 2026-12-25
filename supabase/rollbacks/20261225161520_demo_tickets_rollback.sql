-- Rollback för 20261225161520_demo_tickets.sql.
--
-- Deploya FÖRST tillbaka de gamla versionerna av list-events,
-- admin-event-tickets, admin-list-stuck-emails och export-sales, som annars
-- frågar efter kolumnen demo_kind, och ta bort admin-demo-tickets.
-- Demobiljetterna och deras skanningslogg raderas. Riktiga ordrar rörs inte.

begin;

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
  ) tix on true
  left join lateral (
    select sum(oi.unit_price_ore * oi.qty) as revenue_ore
    from order_items oi
    join orders o on o.id = oi.order_id
    where o.event_id = e.id
      and o.status = 'paid'
      and coalesce(o.archived_reason, '') <> 'test'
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
    ) s on true
    left join lateral (
      select sum(oi.unit_price_ore * oi.qty) as revenue_ore
      from order_items oi
      join orders o on o.id = oi.order_id
      where oi.ticket_type_id = tt.id
        and o.status = 'paid'
        and coalesce(o.archived_reason, '') <> 'test'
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

drop function if exists prepare_demo_tickets(uuid, text[]);
drop trigger if exists guard_demo_orders_insert on orders;
drop trigger if exists guard_demo_orders_update on orders;
drop function if exists guard_demo_orders();

delete from ticket_scans s using tickets t, orders o
 where s.ticket_id = t.id and t.order_id = o.id and o.demo_kind is not null;
delete from tickets t using orders o where t.order_id = o.id and o.demo_kind is not null;
delete from order_items i using orders o where i.order_id = o.id and o.demo_kind is not null;
delete from orders where demo_kind is not null;
alter table orders drop column demo_kind;

notify pgrst, 'reload schema';

commit;
