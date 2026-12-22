-- Skanneranslutning per telefon (Rideau-appen 2.0, fas 1, 2026-12-22).
--
-- Ersätter den delade SCANNER_BEARER_TOKEN: arrangören skapar en kod i
-- admin (scanner_invites), telefonen löser in den (scanner-connect) och får
-- en egen nyckel (scanner_devices) som bara gäller arrangören och de valda
-- datumen. Koder och nycklar lagras bara som hashar, se
-- supabase/functions/_shared/scannerCodes.ts.
--
-- Bara tillägg: appversion 1.4 och de funktioner som redan är deployade
-- fungerar oförändrat efter den här migrationen (admit_group får två nya
-- parametrar med standardvärden, så ett anrop med tre namngivna
-- parametrar träffar fortfarande samma funktion). Kör migrationen FÖRE
-- deploy av funktionerna.
--
-- Rollback: supabase/rollbacks/20261222150000_scanner_access_rollback.sql

begin;

-- === 1. Tabeller ===

create table scanner_invites (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references organizers(id) on delete cascade,
  code_hash text not null unique,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  -- Svenska kalenderdagar. date_to null = tills vidare.
  date_from date not null,
  date_to date,
  redeem_until timestamptz not null,
  max_devices integer not null default 5 check (max_devices between 1 and 50),
  revoked_at timestamptz,
  check (date_to is null or date_to >= date_from)
);
create index scanner_invites_organizer_id_idx on scanner_invites(organizer_id);

create table scanner_devices (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references organizers(id) on delete cascade,
  invite_id uuid not null references scanner_invites(id) on delete cascade,
  token_hash text not null unique,
  device_name text not null,
  date_from date not null,
  date_to date,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index scanner_devices_organizer_id_idx on scanner_devices(organizer_id);
create index scanner_devices_invite_id_idx on scanner_devices(invite_id);

-- Misslyckade anslutningsförsök. ip_hash är en HMAC, aldrig adressen.
create table scanner_connect_failures (
  id bigint generated always as identity primary key,
  ip_hash text not null,
  created_at timestamptz not null default now()
);
create index scanner_connect_failures_ip_idx on scanner_connect_failures(ip_hash, created_at);
create index scanner_connect_failures_created_idx on scanner_connect_failures(created_at);

-- RLS på utan policyer, och inga rättigheter alls: Supabase ger annars
-- anon/authenticated alla rättigheter på nya tabeller i public.
alter table scanner_invites enable row level security;
alter table scanner_devices enable row level security;
alter table scanner_connect_failures enable row level security;
revoke all on scanner_invites, scanner_devices, scanner_connect_failures from public, anon, authenticated;
grant all on scanner_invites, scanner_devices, scanner_connect_failures to service_role;

-- === 2. Nya kolumner ===

alter table ticket_scans
  add column scanner_device_id uuid references scanner_devices(id) on delete set null;
create index ticket_scans_scanner_device_id_idx
  on ticket_scans(scanner_device_id) where scanner_device_id is not null;

alter table organizers add column is_demo boolean not null default false;
update organizers set is_demo = true where slug = 'testscenen';

-- === 3. Inlösen av kod, atomärt ===
--
-- Nekanden returneras som {"denied": "<KOD>"}, inte som exception, så att
-- det misslyckade försöket verkligen sparas.
--
-- Radlåset på koden gör att två telefoner aldrig kan ta samma sista plats.
-- Advisory-låset per IP gör att parallella gissningar räknas en i taget.
-- Spärren gäller bara IP-adressen - aldrig koden eller arrangören, för då
-- skulle en utomstående kunna stoppa ett insläpp.
create function redeem_scanner_invite(
  p_code_hash text,
  p_token_hash text,
  p_device_name text,
  p_ip_hash text
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_invite scanner_invites%rowtype;
  v_organizer organizers%rowtype;
  v_device_id uuid;
  v_failures int;
  v_active int;
begin
  if p_ip_hash is not null then
    perform pg_advisory_xact_lock(hashtextextended('scanner_connect:' || p_ip_hash, 0));
    select count(*) into v_failures
      from scanner_connect_failures
     where ip_hash = p_ip_hash
       and created_at > now() - interval '15 minutes';
    if v_failures >= 10 then
      return jsonb_build_object('denied', 'TOO_MANY_ATTEMPTS');
    end if;
  end if;

  select * into v_invite
    from scanner_invites
   where code_hash = p_code_hash
   for update;

  -- Okänd, avstängd och för gammal kod ger med flit samma svar.
  if not found or v_invite.revoked_at is not null or v_invite.redeem_until <= now() then
    if p_ip_hash is not null then
      insert into scanner_connect_failures (ip_hash) values (p_ip_hash);
    end if;
    return jsonb_build_object('denied', 'CODE_INVALID');
  end if;

  -- En avstängd telefon frigör sin plats.
  select count(*) into v_active
    from scanner_devices
   where invite_id = v_invite.id
     and revoked_at is null;
  if v_active >= v_invite.max_devices then
    return jsonb_build_object('denied', 'CODE_FULL');
  end if;

  select * into v_organizer from organizers where id = v_invite.organizer_id;

  insert into scanner_devices (organizer_id, invite_id, token_hash, device_name, date_from, date_to)
  values (v_invite.organizer_id, v_invite.id, p_token_hash, p_device_name, v_invite.date_from, v_invite.date_to)
  returning id into v_device_id;

  return jsonb_build_object(
    'device_id', v_device_id,
    'organizer_name', v_organizer.name,
    'organizer_slug', v_organizer.slug,
    'date_from', v_invite.date_from,
    'date_to', v_invite.date_to
  );
end;
$$;

revoke all on function redeem_scanner_invite(text, text, text, text) from public, anon, authenticated;
grant execute on function redeem_scanner_invite(text, text, text, text) to service_role;

-- === 4. admit_group: telefonens id i loggen, och arrangörsgräns ===
--
-- Samma funktion som i 20261207124330_admit_group.sql, plus:
--   p_scanner_device_id - skrivs på varje 'group_ok'-rad.
--   p_organizer_id      - satt för en telefonnyckel. En biljett från en
--                         annan arrangör ger då samma svar som en okänd kod.
-- Båda är null för den gamla delade token, och då är beteendet oförändrat.
-- Den gamla versionen tas bort: två överlagringar hade gjort PostgREST:s
-- anrop med tre parametrar tvetydigt.
drop function admit_group(text, text, uuid);

create function admit_group(
  p_ticket_code text,
  p_device text,
  p_event_id uuid,
  p_scanner_device_id uuid default null,
  p_organizer_id uuid default null
)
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

  select * into v_event from events where id = v_ticket.event_id;

  -- Annan arrangörs biljett: avslöja inte ens att den finns.
  if p_organizer_id is not null and v_event.organizer_id is distinct from p_organizer_id then
    return jsonb_build_object('denied', 'TICKET_NOT_FOUND');
  end if;

  -- Fel event ska nekas innan något annat avslöjas om biljetten.
  if p_event_id is not null and p_event_id <> v_ticket.event_id then
    return jsonb_build_object('denied', 'WRONG_EVENT');
  end if;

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
    insert into ticket_scans (ticket_id, scanned_at, device, result, via_ticket_id, scanner_device_id)
    select id, v_now, v_device, 'group_ok', v_ticket.id, p_scanner_device_id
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

revoke all on function admit_group(text, text, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function admit_group(text, text, uuid, uuid, uuid) to service_role;

-- === 5. Rensa misslyckade försök äldre än ett dygn, varje timme ===
-- cron.schedule med samma jobbnamn ersätter ett befintligt jobb.
select cron.schedule(
  'purge-scanner-connect-failures',
  '23 * * * *',
  $$delete from public.scanner_connect_failures where created_at < now() - interval '1 day';$$
);

notify pgrst, 'reload schema';

commit;
