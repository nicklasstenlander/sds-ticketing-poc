-- Rollback för 20261222144343_scanner_access.sql.
--
-- Deploya FÖRST tillbaka de gamla versionerna av list-events, scan-ticket
-- och admit-group. Alla anslutna telefoner tappar sin nyckel, och kolumnen
-- ticket_scans.scanner_device_id (vilken telefon som skannade) försvinner.

begin;

select cron.unschedule('purge-scanner-connect-failures');

drop function if exists redeem_scanner_invite(text, text, text, text);
drop function if exists admit_group(text, text, uuid, uuid, uuid);

alter table ticket_scans drop column if exists scanner_device_id;
alter table organizers drop column if exists is_demo;
drop table if exists scanner_devices;
drop table if exists scanner_invites;
drop table if exists scanner_connect_failures;

-- admit_group som i 20261207124330_admit_group.sql.
create or replace function admit_group(p_ticket_code text, p_device text, p_event_id uuid)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_ticket tickets%rowtype;
  v_event events%rowtype;
  v_order orders%rowtype;
  v_now timestamptz := now();
  v_device text := coalesce(nullif(btrim(p_device), ''), 'okänd enhet');
  v_admitted int := 0;
  v_group_size int;
  v_checked_in_total int;
begin
  select * into v_ticket
    from tickets
   where ticket_code = upper(btrim(p_ticket_code))
   for update;

  if not found then
    return jsonb_build_object('denied', 'TICKET_NOT_FOUND');
  end if;

  -- Fel event ska nekas innan något annat avslöjas om biljetten.
  if p_event_id is not null and p_event_id <> v_ticket.event_id then
    return jsonb_build_object('denied', 'WRONG_EVENT');
  end if;

  select * into v_event from events where id = v_ticket.event_id;
  select * into v_order from orders where id = v_ticket.order_id;

  if v_event.archived_at is not null or v_order.archived_at is not null then
    return jsonb_build_object('denied', 'ARCHIVED');
  end if;
  if v_event.status = 'cancelled' then
    return jsonb_build_object('denied', 'EVENT_CANCELLED');
  end if;
  if v_order.status = 'cancelled' then
    return jsonb_build_object('denied', 'ORDER_CANCELLED');
  end if;
  if v_ticket.status = 'void' then
    return jsonb_build_object('denied', 'TICKET_VOID');
  end if;
  -- Gruppen får bara släppas in från en biljett som själv redan är incheckad.
  if v_ticket.status <> 'checked_in' then
    return jsonb_build_object('denied', 'NOT_CHECKED_IN');
  end if;

  -- Bara 'valid' på SAMMA event och order. void och redan incheckade rörs inte.
  with admitted as (
    update tickets
       set status = 'checked_in',
           checked_in_at = v_now,
           checked_in_by = v_device
     where order_id = v_ticket.order_id
       and event_id = v_ticket.event_id
       and status = 'valid'
    returning id
  ), logged as (
    insert into ticket_scans (ticket_id, scanned_at, device, result, via_ticket_id)
    select id, v_now, v_device, 'group_ok', v_ticket.id
      from admitted
    returning 1
  )
  select count(*) into v_admitted from logged;

  select count(*) filter (where status <> 'void'),
         count(*) filter (where status = 'checked_in')
    into v_group_size, v_checked_in_total
    from tickets
   where order_id = v_ticket.order_id
     and event_id = v_ticket.event_id;

  return jsonb_build_object(
    'admitted', v_admitted,
    'group_size', v_group_size,
    'checked_in_total', v_checked_in_total
  );
end;
$$;

revoke all on function admit_group(text, text, uuid) from public;
revoke all on function admit_group(text, text, uuid) from anon;
revoke all on function admit_group(text, text, uuid) from authenticated;
grant execute on function admit_group(text, text, uuid) to service_role;

notify pgrst, 'reload schema';

commit;
