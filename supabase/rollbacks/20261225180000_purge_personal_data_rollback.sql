-- Rollback för 20261225180000_purge_personal_data.sql.
--
-- Raderade uppgifter går INTE att få tillbaka. Är gallringen redan körd på
-- riktigt räcker det oftast att stänga av nattjobbet:
--   select cron.unschedule('purge-personal-data');
--
-- Skriptet stannar om någon order har raderade uppgifter. Då behövs
-- buyer_erased_at för att inga mejl ska gå till adresser som inte finns.
--
-- Deploya FÖRST tillbaka de gamla versionerna av funktionerna som läser
-- kolumnen (listan står i docs/gallring.md).

begin;

do $$
begin
  if exists (select 1 from orders where buyer_erased_at is not null) then
    raise exception 'Det finns ordrar med raderade uppgifter. Stäng av nattjobbet i stället.';
  end if;
end $$;

select cron.unschedule(jobid) from cron.job where jobname = 'purge-personal-data';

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

revoke all on function claim_confirmation_email(uuid, boolean) from public, anon, authenticated;
grant execute on function claim_confirmation_email(uuid, boolean) to service_role;

drop function purge_personal_data(boolean);
drop table purge_log;
drop trigger mark_erased_buyer_copy on orders;
drop function mark_erased_buyer_copy();
alter table orders drop column buyer_erased_at;

notify pgrst, 'reload schema';

commit;
