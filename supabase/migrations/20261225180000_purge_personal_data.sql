-- Automatisk gallring av personuppgifter (2026-12-25). Regler, tider och
-- skötsel: docs/gallring.md.
--
-- purge_personal_data(p_dry_run) tar bort eller ersätter personuppgifter
-- som inte längre behövs och svarar med antal per regel. true (standard)
-- räknar bara. Belopp, moms, datum, Stripe-id, biljettstatus och
-- incheckningstid rörs aldrig, så försäljning, bokföringsunderlag och
-- antal incheckade blir desamma före och efter.
--
-- Beslut:
--   * Varje regel har EN fråga som väljer rader. Provkörningen räknar
--     samma urval som den riktiga körningen ändrar.
--   * En regel som misslyckas rullas tillbaka för sig, syns i purge_log
--     med felkod och stoppar inte de andra. Bara felkoden sparas:
--     feltexten kan innehålla uppgifter ur raden.
--   * Namnet blir 'Raderad' och adressen en egen, slumpad adress på
--     .invalid per order. order-status visar delade ordrar med samma
--     köparadress för varandra, så en gemensam adress skulle kunna visa
--     någon annans biljetter.
--   * claim_confirmation_email är grinden för alla biljettmejl och säger
--     nu nej när uppgifterna är raderade.
--
-- Kör migrationen FÖRE deploy av funktionerna, som läser buyer_erased_at.
-- De funktioner som redan är deployade fungerar oförändrat.
--
-- Nattjobbet slås INTE på här, se scripts/sql/enable-purge-cron.sql.
--
-- Rollback: supabase/rollbacks/20261225180000_purge_personal_data_rollback.sql

begin;

-- === 1. Märkningen på ordern ===

alter table orders add column buyer_erased_at timestamptz;

comment on column orders.buyer_erased_at is
  'När köparens namn och e-post ersattes av gallringen (purge_personal_data). Null = uppgifterna finns kvar. Satt = inga mejl till köparen.';

-- split_paid_order kopierar köparen till den nya ordern. Hinner gallringen
-- emellan edge-funktionens kontroll och delningen ska även den nya ordern
-- räknas som raderad, annars släpps ett mejl till den påhittade adressen.
create function mark_erased_buyer_copy()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.buyer_erased_at := now();
  return new;
end;
$$;

revoke all on function mark_erased_buyer_copy() from public, anon, authenticated;

create trigger mark_erased_buyer_copy
  before insert on orders
  for each row
  when (new.buyer_email like '%@raderad.invalid' and new.buyer_erased_at is null)
  execute function mark_erased_buyer_copy();

-- === 2. Loggen: tid, regel och antal. Aldrig personuppgifter. ===

create table purge_log (
  id bigint generated always as identity primary key,
  run_id uuid not null,
  run_at timestamptz not null default now(),
  dry_run boolean not null,
  rule text not null,
  affected int,
  error_code text,
  check ((affected is null) <> (error_code is null))
);

comment on table purge_log is
  'En rad per regel och körning av purge_personal_data. affected = antal rader, error_code = Postgres felkod om regeln misslyckades.';

create index purge_log_run_at_idx on purge_log(run_at);

alter table purge_log enable row level security;
revoke all on table purge_log from anon, authenticated;
-- Inga policyer: bara postgres och service role kommer åt loggen.

-- === 3. Gallringen ===

create function purge_personal_data(p_dry_run boolean default true)
returns table(rule text, affected int, error_code text)
language plpgsql
set search_path = public
as $$
#variable_conflict use_column
declare
  -- Tiderna. Ändras de här ska docs/gallring.md och integritetssidan
  -- ändras samtidigt.
  c_abandoned_orders   constant interval := interval '30 days';
  c_webhook_payload    constant interval := interval '30 days';
  c_waitlist           constant interval := interval '30 days';
  c_applications       constant interval := interval '12 months';
  c_form_attempts      constant interval := interval '30 days';
  c_ticket_scans       constant interval := interval '12 months';
  c_checked_in_by      constant interval := interval '12 months';
  c_scanner_devices    constant interval := interval '12 months';
  c_purge_log          constant interval := interval '12 months';
  -- Köp gallras 1 januari så här många år efter det senare av köpåret och
  -- föreställningsåret. Brutet räkenskapsår kan kräva ett år till.
  c_purchase_years     constant int := 8;

  c_tz                 constant text := 'Europe/Stockholm';
  c_rules              constant text[] := array[
    'abandoned_orders', 'webhook_payload', 'waitlist', 'applications', 'form_attempts',
    'ticket_scans', 'checked_in_by', 'scanner_devices', 'scanner_invites', 'purchases', 'purge_log'];

  v_now    timestamptz := now();
  v_dry    boolean := coalesce(p_dry_run, true);
  v_run    uuid := gen_random_uuid();
  v_rule   text;
  v_uuids  uuid[];
  v_count  int;
  v_error  text;
begin
  foreach v_rule in array c_rules loop
    v_count := null;
    v_error := null;
    begin
      case v_rule

      -- Avbrutna köp: aldrig betalda, inga biljetter, och ingen händelse
      -- från Stripe som fortfarande behöver utredas. Bara händelser som
      -- inte är 'done' har säkert kvar sin payload, och det är just de
      -- som avgör.
      when 'abandoned_orders' then
        v_uuids := array(
          select o.id from orders o
           where o.status = 'expired'
             and o.paid_at is null
             and o.stripe_payment_intent_id is null
             and o.demo_kind is null
             and o.buyer_erased_at is null
             and o.created_at < v_now - c_abandoned_orders
             and not exists (select 1 from tickets t where t.order_id = o.id)
             and not exists (
               select 1 from webhook_events w
                where w.status <> 'done'
                  and (w.payload #>> '{data,object,client_reference_id}' = o.id::text
                    or w.payload #>> '{data,object,metadata,order_id}' = o.id::text
                    or w.payload #>> '{data,object,id}' = o.stripe_session_id)));
        v_count := cardinality(v_uuids);

      -- Raden måste vara kvar: provider_event_id hindrar att en händelse
      -- som Stripe skickar igen behandlas två gånger.
      when 'webhook_payload' then
        v_uuids := array(
          select w.id from webhook_events w
           where w.payload is not null
             and w.status = 'done'
             and w.created_at < v_now - c_webhook_payload);
        v_count := cardinality(v_uuids);
        if not v_dry then
          update webhook_events set payload = null where id = any(v_uuids);
        end if;

      -- Event utan datum har starts_at null och kommer aldrig med.
      when 'waitlist' then
        v_uuids := array(
          select l.id from waitlist_entries l
            join events e on e.id = l.event_id
           where e.starts_at < v_now - c_waitlist);
        v_count := cardinality(v_uuids);
        if not v_dry then
          delete from waitlist_entries where id = any(v_uuids);
        end if;

      -- Godkända ansökningar blev arrangörer och rörs inte.
      when 'applications' then
        v_uuids := array(
          select a.id from organizer_applications a
           where a.status <> 'approved'
             and coalesce(a.reviewed_at, a.created_at) < v_now - c_applications);
        v_count := cardinality(v_uuids);
        if not v_dry then
          delete from organizer_applications where id = any(v_uuids);
        end if;

      when 'form_attempts' then
        if v_dry then
          select count(*) into v_count from form_submission_attempts where created_at < v_now - c_form_attempts;
        else
          delete from form_submission_attempts where created_at < v_now - c_form_attempts;
          get diagnostics v_count = row_count;
        end if;

      when 'ticket_scans' then
        if v_dry then
          select count(*) into v_count from ticket_scans where scanned_at < v_now - c_ticket_scans;
        else
          delete from ticket_scans where scanned_at < v_now - c_ticket_scans;
          get diagnostics v_count = row_count;
        end if;

      -- Status och checked_in_at är kvar, så antalet incheckade ändras inte.
      when 'checked_in_by' then
        v_uuids := array(
          select t.id from tickets t
            join orders o on o.id = t.order_id
           where t.checked_in_by is not null
             and t.checked_in_at < v_now - c_checked_in_by
             and o.demo_kind is null);
        v_count := cardinality(v_uuids);
        if not v_dry then
          update tickets set checked_in_by = null where id = any(v_uuids);
        end if;

      -- Åtkomsten upphör när den stängs av eller går ut, det som sker
      -- först. En nyckel går ut 04:00 dagen efter date_to (isKeyExpired).
      when 'scanner_devices' then
        v_uuids := array(
          select d.id from scanner_devices d
           where least(d.revoked_at, (d.date_to + 1 + time '04:00') at time zone c_tz) < v_now - c_scanner_devices);
        v_count := cardinality(v_uuids);
        if not v_dry then
          delete from scanner_devices where id = any(v_uuids);
        end if;

      -- Koden tas bort när ingen telefon är kvar på den och den inte har
      -- gått att använda på lika länge. Telefoner som regeln ovan tar
      -- bort räknas som borta även i en provkörning.
      when 'scanner_invites' then
        v_uuids := array(
          select i.id from scanner_invites i
           where least(i.revoked_at, i.redeem_until) < v_now - c_scanner_devices
             and not exists (
               select 1 from scanner_devices d
                where d.invite_id = i.id
                  and (least(d.revoked_at, (d.date_to + 1 + time '04:00') at time zone c_tz)
                       < v_now - c_scanner_devices) is not true));
        v_count := cardinality(v_uuids);
        if not v_dry then
          -- Telefonerna är normalt redan borta. Misslyckades regeln ovan
          -- får koden inte dra med sig dem (on delete cascade).
          delete from scanner_invites i
           where i.id = any(v_uuids)
             and not exists (select 1 from scanner_devices d where d.invite_id = i.id);
          get diagnostics v_count = row_count;
        end if;

      -- Betalda och återbetalda köp. En utgången order med spår av en
      -- betalning räknas hit, inte som avbrutet köp. Saknas paid_at (några
      -- gamla ordrar) gäller created_at som köpdatum.
      when 'purchases' then
        v_uuids := array(
          select o.id from orders o
            left join events e on e.id = o.event_id
           where o.demo_kind is null
             and o.buyer_erased_at is null
             and (o.status in ('paid', 'cancelled')
                  or (o.status = 'expired' and (
                        o.paid_at is not null
                        or o.stripe_payment_intent_id is not null
                        or exists (select 1 from tickets t where t.order_id = o.id))))
             and coalesce(o.paid_at, o.created_at) is not null
             and greatest(
                   extract(year from coalesce(o.paid_at, o.created_at) at time zone c_tz),
                   extract(year from e.starts_at at time zone c_tz)
                 ) + c_purchase_years <= extract(year from v_now at time zone c_tz));
        v_count := cardinality(v_uuids);

      when 'purge_log' then
        if v_dry then
          select count(*) into v_count from purge_log where run_at < v_now - c_purge_log;
        else
          delete from purge_log where run_at < v_now - c_purge_log;
          get diagnostics v_count = row_count;
        end if;
      end case;

      if v_rule in ('abandoned_orders', 'purchases') and not v_dry then
        update orders
           set buyer_name = 'Raderad',
               buyer_email = 'raderad-' || replace(gen_random_uuid()::text, '-', '') || '@raderad.invalid',
               buyer_erased_at = v_now
         where id = any(v_uuids);
        update tickets set holder_name = 'Raderad'
         where order_id = any(v_uuids) and holder_name is not null;
      end if;
    exception when others then
      v_count := null;
      v_error := sqlstate;
    end;

    insert into purge_log (run_id, run_at, dry_run, rule, affected, error_code)
    values (v_run, v_now, v_dry, v_rule, v_count, v_error);

    rule := v_rule;
    affected := v_count;
    error_code := v_error;
    return next;
  end loop;
end;
$$;

revoke all on function purge_personal_data(boolean) from public, anon, authenticated;
grant execute on function purge_personal_data(boolean) to service_role;

-- === 4. Inga biljettmejl när uppgifterna är raderade ===

-- Som i 20261225161520, med "buyer_erased_at is null".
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
     and buyer_erased_at is null
     and (p_force or confirmation_email_sent_at is null)
     and (confirmation_email_claimed_at is null or confirmation_email_claimed_at < now() - interval '2 minutes')
  returning true into v_claimed;

  return coalesce(v_claimed, false);
end;
$$;

revoke all on function claim_confirmation_email(uuid, boolean) from public, anon, authenticated;
grant execute on function claim_confirmation_email(uuid, boolean) to service_role;

notify pgrst, 'reload schema';

commit;
