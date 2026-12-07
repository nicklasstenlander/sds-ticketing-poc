-- "Släpp in hela gruppen" (skannern, 2026-12-07).
--
-- 1. ticket_scans.via_ticket_id: vid en gruppinchecking loggas EN rad per
--    incheckad biljett (ticket_id = den incheckade biljetten, result =
--    'group_ok'), och via_ticket_id pekar på den biljett personalen
--    faktiskt skannade. NULL för alla vanliga skanningar. result är fri
--    text (ingen CHECK-constraint, se init.sql), så 'group_ok' kräver
--    ingen ändring av constrainten.
--
--    Räknare i det här repot (list-events checked_in_count,
--    core_event_stats) läser tickets.status = 'checked_in', inte
--    ticket_scans, och räknar därmed gruppincheckade biljetter
--    automatiskt. Kod UTANFÖR repot som räknar ticket_scans.result = 'ok'
--    måste också räkna 'group_ok' (se admit_group-kommentaren i
--    IOS_HANDOFF.md).
--
-- 2. admit_group(): hela gruppincheckningen i EN transaktion. Slår upp den
--    skannade biljetten, nekar vid ogiltiga lägen och checkar sedan in
--    ordens övriga 'valid'-biljetter på SAMMA event. Nekanden returneras
--    som {"denied": "<KOD>"} (inte som exception) så att edge-funktionen
--    kan ge ett tydligt svar utan att tolka felmeddelanden.
--
--    Samtidighet: den skannade biljetten låses (for update), och
--    incheckningen är ett enda UPDATE ... WHERE status = 'valid', så två
--    enheter som trycker samtidigt kan aldrig checka in samma biljett
--    två gånger - den andra ser 0 kvarvarande och får admitted = 0.
--
-- Låst till service_role, precis som cancel_paid_order/finalize_paid_order
-- (se 20261012020000_cancel_order_function.sql för motiveringen).

alter table ticket_scans add column if not exists via_ticket_id uuid references tickets(id);
create index if not exists ticket_scans_via_ticket_id_idx on ticket_scans(via_ticket_id) where via_ticket_id is not null;
-- scan-ticket frågar "har den här biljetten checkats in via gruppen?" vid varje duplicate.
create index if not exists ticket_scans_group_ok_idx on ticket_scans(ticket_id) where result = 'group_ok';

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
