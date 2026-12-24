-- Kategori, ort och "Passar barn" på events (Rideau 2.0, fas 3B). Bara
-- tillägg: befintliga event får null, null och false.
--
-- Kategorierna står även i supabase/functions/_shared/eventCategories.ts
-- (namn och ordning). En ny kategori: byt ut events_category_check i en ny
-- migration, lägg till en rad i filen och deploya admin-create-event,
-- admin-update-event och app-events. Appen behöver inte uppdateras.
-- scripts/check-event-categories.mjs jämför listorna.
--
-- Återgång: koden före fas 3B använder inte kolumnerna, så de kan ligga kvar.
alter table events
  add column category text,
  add column city text,
  add column family_friendly boolean not null default false;

alter table events add constraint events_category_check
  check (category in ('dance', 'theatre', 'musical_show', 'music', 'comedy', 'sport', 'talk', 'other'));
alter table events add constraint events_city_check
  check (char_length(city) between 1 and 60 and city !~ '^\s|\s$');

-- Som i 20260816000000_event_description.sql, plus de tre nya kolumnerna.
create or replace function duplicate_event(p_event_id uuid)
returns table (new_event_id uuid, new_slug text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_source events%rowtype;
  v_slug text;
  v_attempt int := 2;
  v_new_id uuid;
begin
  select * into v_source from events where id = p_event_id;
  if not found then
    raise exception 'event_not_found';
  end if;

  v_slug := v_source.slug || '-kopia';
  while exists (select 1 from events where slug = v_slug) loop
    v_slug := v_source.slug || '-kopia-' || v_attempt;
    v_attempt := v_attempt + 1;
  end loop;

  insert into events (slug, title, venue, description, starts_at, capacity, sold_count, status, organizer_id,
    category, city, family_friendly)
  values (
    v_slug,
    'Kopia av ' || v_source.title,
    v_source.venue,
    v_source.description,
    null,
    v_source.capacity,
    0,
    'draft',
    v_source.organizer_id,
    v_source.category,
    v_source.city,
    v_source.family_friendly
  )
  returning id into v_new_id;

  insert into ticket_types (event_id, name, price_ore, vat_rate, sold_count, sort_order)
  select v_new_id, tt.name, tt.price_ore, tt.vat_rate, 0, tt.sort_order
  from ticket_types tt
  where tt.event_id = p_event_id;

  new_event_id := v_new_id;
  new_slug := v_slug;
  return next;
end;
$$;

-- "create or replace" behåller rättigheterna; upprepas som skydd.
revoke all on function duplicate_event(uuid) from public, anon, authenticated;
grant execute on function duplicate_event(uuid) to service_role;

notify pgrst, 'reload schema';
