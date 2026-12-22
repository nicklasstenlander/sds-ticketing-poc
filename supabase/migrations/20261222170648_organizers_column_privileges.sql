-- Begränsa vilka kolumner i organizers som webbens nycklar får läsa.
--
-- RLS-policyn på organizers väljer RADER (aktiva arrangörer), inte
-- kolumner. Supabases standardrättigheter gav anon och authenticated
-- SELECT på hela tabellen, så vem som helst med den publika nyckeln kunde
-- läsa contact_email, stripe_account_id och övriga interna kolumner.
--
-- Webben läser organizers bara inbäddad i events (/evenemang, köpsidan,
-- skylten): name, slug, terms_url och is_demo, plus id för kopplingen.
-- Admin läser arrangörer genom edge-funktionerna (service_role), som inte
-- påverkas.
--
-- En ny kolumn är inte läsbar för webben förrän den läggs till här med ett
-- eget grant. "select *" på organizers ger 42501 för webbens nycklar.
--
-- Återgång: grant select on table public.organizers to anon, authenticated;
revoke select on table public.organizers from anon, authenticated;
grant select (id, name, slug, terms_url, is_demo) on table public.organizers to anon, authenticated;
