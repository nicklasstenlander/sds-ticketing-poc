-- Demoeventet till Apples granskare (Rideau 2.0, fas 4).
--
-- Körs en gång, efter Nicklas OK. Kan köras igen utan att något händer.
-- Hör eventet inte till en arrangör med is_demo skapas ingenting.
--
-- Biljetterna släpps först samma dag som föreställningen, så ingen kan
-- köpa en riktig biljett till demoeventet via direktlänken.
with organizer as (
  select id from organizers where slug = 'testscenen' and is_demo
), event as (
  insert into events (organizer_id, slug, title, description, venue, city, category, starts_at, sales_open_at, status, capacity)
  select id, 'rideau-demo', 'Rideau Demo Show',
    'Demo för Apples granskare. Demo event for App Review.',
    'Testscenen', 'Sollentuna', 'dance',
    timestamp '2031-05-10 18:00' at time zone 'Europe/Stockholm',
    timestamp '2031-05-10 12:00' at time zone 'Europe/Stockholm',
    'published', 100
  from organizer
  on conflict (slug) do nothing
  returning id
)
insert into ticket_types (event_id, name, price_ore, vat_rate, sort_order)
select event.id, t.name, t.price_ore, 6, t.sort_order
from event, (values ('Vuxen', 15000, 0), ('Barn', 8000, 1)) as t(name, price_ore, sort_order);
