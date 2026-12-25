# Gallring av personuppgifter

Databasfunktionen `purge_personal_data` tar bort eller ersätter
personuppgifter som inte längre behövs. Belopp, moms, datum, Stripe-id,
biljettstatus och incheckningstid rörs aldrig, så försäljningssiffror,
bokföringsunderlag och antal incheckade är desamma före och efter.

Tiderna står överst i funktionen
(`supabase/migrations/20261225180000_purge_personal_data.sql`) och i
tabellen här. Ändras de ska även integritetssidan ändras.

## Reglerna

| Regel i loggen | Vad | Tid | Vad som händer |
|---|---|---|---|
| `abandoned_orders` | Avbrutna köp | 30 dagar efter att ordern skapades | Namn och e-post ersätts, ordern finns kvar |
| `webhook_payload` | Innehållet i Stripes händelser | 30 dagar | `payload` blir null, raden finns kvar |
| `waitlist` | Väntelistan | 30 dagar efter föreställningen | Raden tas bort, oavsett status |
| `applications` | Ansökningar som inte blev av | 12 månader efter beslut, eller efter att de kom in om de inte behandlats | Raden tas bort. Godkända rörs inte |
| `form_attempts` | IP-adresser från ansökningsformuläret | 30 dagar | Raden tas bort |
| `ticket_scans` | Skanningsloggen | 12 månader | Raden tas bort |
| `checked_in_by` | Vem som checkade in biljetten | 12 månader | Fältet blir null |
| `scanner_devices` | Skannertelefoner | 12 månader efter att åtkomsten gick ut eller stängdes av | Raden tas bort |
| `scanner_invites` | Skannerkoder utan telefoner | 12 månader efter att koden slutade gå att använda | Raden tas bort |
| `purchases` | Betalda och återbetalda köp | 1 januari, 8 år efter det senare av köpåret och föreställningsåret | Namn och e-post ersätts, även namnet på biljetterna |
| `purge_log` | Gallringens egen logg | 12 månader | Raden tas bort |

**Avbrutet köp** betyder att allt det här stämmer: ordern har gått ut, den
har aldrig betalats, den har inget betalnings-id och inga biljetter, och
det finns ingen händelse från Stripe för den som inte är klar (`done`).

**Händelser från Stripe som inte är klara** behåller sitt innehåll tills de
är utredda. Själva raden tas aldrig bort: den hindrar att en händelse som
Stripe skickar igen behandlas två gånger.

**Betalda köp:** ett köp i december 2026 till en föreställning i januari
2027 gallras den 1 januari 2035. Årsskiftet räknas i svensk tid. Saknas
`paid_at` räknas dagen då ordern skapades. Regeln träffar inget före 2034.

Bokföring ska sparas till och med det sjunde året efter det kalenderår då
räkenskapsåret avslutades. Åtta år räcker för en arrangör med kalenderår,
som SDS från och med räkenskapsåret som slutar den 31 december 2026. **En
arrangör med brutet räkenskapsår kan behöva ett år till.** Då måste regeln
ändras innan dess köp blir åtta år.

**Undantag:** demobiljetterna (`demo_kind`) och event utan datum (väntelistan).

## När köparens uppgifter är raderade

`orders.buyer_erased_at` är satt, namnet är `Raderad` och e-postadressen är
en påhittad adress på `.invalid`, en egen för varje order.

- Inga mejl går till köparen. `claim_confirmation_email` säger nej, och
  återbetalningsmejlet har en egen spärr.
- "Skicka biljetter igen", "Flytta" och "Dela" är borta i admin, och
  servern svarar "Köparens uppgifter är raderade."
- En återbetalning i Stripe avbokar ordern som vanligt, men utan mejl.
- QR-koden fungerar som förut.

Spärrarna finns i `admin-resend-tickets`, `admin-move-order`,
`admin-split-order`, `retry-confirmation-emails`, `stripe-webhook`,
`admin-list-stuck-emails`, `admin-event-tickets` och `admin-recent-orders`.

## Köra

```sql
select * from purge_personal_data();       -- provkörning: räknar, ändrar inget
select * from purge_personal_data(false);  -- på riktigt, går inte att ångra
```

Bara `postgres` och `service_role` får köra den. Den går att köra hur många
gånger som helst; en andra körning ändrar inget.

Varje körning ger en rad per regel i `purge_log`, även provkörningar
(`dry_run`). Loggen har bara antal. Misslyckas en regel rullas den tillbaka
och de andra körs ändå. Då är `affected` tom och `error_code` har Postgres
felkod:

```sql
select run_at, rule, affected, error_code from purge_log
 where not dry_run and run_at > now() - interval '7 days'
 order by id desc;
```

## Nattjobbet

`scripts/sql/enable-purge-cron.sql` slår på det, varje natt 02:47 UTC.
Migrationen gör det inte.

```sql
select cron.unschedule('purge-personal-data');  -- stänger av
```

## Ordning vid införandet

1. Kör migrationen.
2. Deploya de åtta funktionerna ovan. De läser `buyer_erased_at` och måste
   därför komma efter migrationen.
3. Merga, så att admin på webben får samma ändringar.
4. Provkör och jämför antalen med det väntade. **Stanna och vänta på OK.**
5. Kör på riktigt. Jämför försäljningssiffrorna före och efter.
6. Slå på nattjobbet och titta i `purge_log` dagen efter.

**Backa:** före den första riktiga körningen, deploya tillbaka funktionerna
och kör `supabase/rollbacks/20261225180000_purge_personal_data_rollback.sql`.
Efter den går uppgifterna inte att få tillbaka och skriptet stannar. Stäng i
stället av nattjobbet.

## Det som gallringen inte når

- **Supabase säkerhetskopior** görs dagligen och sparas i sju dagar.
  Raderade uppgifter kan finnas där så länge. Återställs en kopia ska
  gallringen köras direkt efteråt.
- **Egna kopior** från `scripts/backup.sh` måste tas bort för hand.
- **Stripe och Resend** sparar uppgifter enligt sina egna regler.
- **Inloggningar** för arrangörernas användare.

## Test

`scripts/check-purge-e2e.mjs` kör databasfunktionen och de riktiga
edge-funktionerna mot en lokal databas, med en rad på var sida om varje
gräns.
