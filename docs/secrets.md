# Secrets — namn, aldrig värden

Snapshot av `supabase secrets list` för projekt `oyqgxnmwojjjpoubdlfa`, taget
i samband med pre-live-backupen (tagg `pre-live-2026-10-02`). **Inga
värden i denna fil** — bara namn och vad respektive secret gör. Aktuella
värden ska finnas i 1Password.

## Supabase Edge Function secrets

| Secret | Används av | Vad den gör |
|---|---|---|
| `STRIPE_SECRET_KEY` | `_shared/stripe.ts`, `create-order`, `admin-connect-stripe`, m.fl. | Stripe API-nyckel för plattformskontot. **Pekar idag på Moon Movements ABs Stripe-konto — måste bytas till Childproof AB innan Live mode.** |
| `STRIPE_WEBHOOK_SECRET` | `stripe-webhook` | Signeringshemlighet för webhook-destinationen "Biljett-checkout" (Ditt konto, `checkout.session.*`). |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | `stripe-webhook` | Signeringshemlighet för den andra webhook-destinationen "Stripe Connect-onboarding" (Anslutna konton, `account.updated`). `stripe-webhook` provar `STRIPE_WEBHOOK_SECRET` först och faller tillbaka hit. |
| `PLATFORM_FEE_RATE` | `_shared/platformFee.ts` | Plattformsavgift i percent-läge (t.ex. `0.02` = 2 %), delas av alla arrangörer. Gäller bara när `PLATFORM_FEE_MODE` inte är satt till `flat_per_ticket`. |
| `RESEND_API_KEY` | mail-utskick (bekräftelse, admin-inbjudan, m.fl.) | API-nyckel till Resend. |
| `RESEND_FROM` | samma | Avsändaradress för utgående mail. Blir `Rideau <biljetter@rideau.nu>` när domänen är verifierad i Resend, se `docs/domain.md`. |
| `SUPPORT_REPLY_TO_EMAIL` | `_shared/replyTo.ts` (biljettmejl, återbetalning, väntelista), `admin-reject-application` | Svarsadress när arrangören saknar `contact_email`. Visas också i biljettens PDF. Saknas den, eller är den ogiltig, skickas mejlet utan svarsadress (`admin-reject-application` använder då `RESEND_FROM`). Blir `info@rideau.nu` när adressen tar emot mejl. |
| `FRONTEND_BASE_URL` | `create-order`, `public-apply-organizer`, `admin-invite-member` | Basen för länkar som skickas i mail/redirects (t.ex. tillbaka till köpsidan). Blir `https://rideau.nu`, se `docs/domain.md`. |
| `APP_LINKS_ENABLED` | `_shared/appLinks.ts` (alla funktioner som skickar biljettmejl) | Valfri. `true` visar knappen "Visa i Rideau-appen" i biljettmejlen. Allt annat, eller ingen secret, är avstängt. Sätts först när appen finns i App Store. |
| `APPLICATION_NOTIFY_EMAIL` | `public-apply-organizer` | Valfri. Mottagare av notismejlet när någon skickar en arrangörsansökan från Kontakt-sidan. Utan secret används nicklas.stenlander@me.com. |
| `CRON_SECRET` | `release-expired-orders` | Delas med GitHub Actions-schemat (`release-expired-orders.yml`) som auktorisering för cron-anropet. |
| `SENTRY_DSN` | alla edge functions | Publik Sentry-klientnyckel (samma värde som `VITE_SENTRY_DSN`). Saknas den körs funktionerna utan felrapportering. Inte en hemlighet, men sätts som secret så den inte hårdkodas. |
| `SENTRY_ENVIRONMENT` | alla edge functions | Valfri. `production` (default) ger `tracesSampleRate` 0.2, `development` ger 1.0. |
| `SENTRY_RELEASE` | alla edge functions | Valfri release-tagg (t.ex. git-SHA) så fel kan kopplas till en deploy. |

SDK:t sätter `user.ip_address` till `null`. Sentry kan ändå spara IP och `user.geo` från anslutningen. I projektet `sds-ticketing-poc`: Settings → Security & Privacy → Prevent Storing of IP Addresses, plus en Advanced Data Scrubbing-regel som tar bort `$user.geo.**` om plats inte ska sparas.
| `SIE_ACCOUNT_CLEARING` | `export-sales` | Avräkningskonto för Stripe, 1581 från december 2026. Debiteras av försäljningen, krediteras av Stripe-avgifterna. Läses före det äldre `SIE_ACCOUNT_RECEIVABLE`. |
| `SIE_ACCOUNT_STRIPE_FEES` | `export-sales` | Konto för Stripe-avgifter i läget "Stripe-avgifter" (6570). Default 6570. |
| `SIE_ACCOUNT_REVENUE`, `SIE_ACCOUNT_VAT` | — | ⚠️ **Matchar inte vad koden läser.** `platform-export-revenue/index.ts` läser `PLATFORM_SIE_ACCOUNT_REVENUE`/`_VAT`/`_CLEARING` (med `PLATFORM_`-prefix) — `SIE_ACCOUNT_REVENUE`/`_VAT` utan prefix läses alltså aldrig av den, funktionen faller tillbaka på sina hårdkodade default-konton (3041/2611/1580). Antingen döp om secreten eller rätta koden innan plattformens egen bokföringsexport litas på. |
| `ADMIN_PIN` | — (avvecklad) | Äldre delad PIN-kod för admin-inloggning (se `_shared/adminToken.ts`). Läses inte längre av någon funktion — ersatt av riktig Supabase Auth per arrangör. Säker att ta bort. |
| `ADMIN_SESSION_SECRET` | — (avvecklad) | Hörde ihop med samma äldre PIN-flöde som ovan. Läses inte längre. Säker att ta bort. |

**Borttagen:** `SCANNER_BEARER_TOKEN`, den delade token för appversion 1.4
(fas 3 av Rideau 2.0, 2026-12-23). Ingen funktion läser den. Varje telefon har
en egen nyckel i tabellen `scanner_devices`, se `_shared/scannerAuth.ts`. Sätt
den inte igen.

**Satta men inte verifierade i det här repot:** `SIE_ACCOUNT_RECEIVABLE`
och `SIE_ACCOUNT_VAT_6/_12/_25` (valfria — `export-sales` har egna
defaultkonton om de saknas). Inga av dessa fanns i secrets-listan vid backuptillfället.

**Supabase-hanterade (sätts aldrig manuellt):** `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_DB_URL`,
`SUPABASE_JWKS`, `SUPABASE_PUBLISHABLE_KEYS`, `SUPABASE_SECRET_KEYS` —
injiceras automatiskt av Supabase i varje Edge Function, finns med i
`secrets list` men är inte något ni själva satt eller behöver flytta
över manuellt till ett nytt projekt.

## GitHub Actions secrets (repo → Settings → Secrets and variables → Actions)

| Secret | Används av | Vad den gör |
|---|---|---|
| `VITE_SUPABASE_URL` | `deploy.yml` | Byggs in i frontend-bundlen (GitHub Pages-deploy). |
| `VITE_SUPABASE_ANON_KEY` | `deploy.yml` | Samma, publik anon-nyckel. |
| `SUPABASE_FUNCTIONS_URL` | `release-expired-orders.yml` | Bas-URL till Edge Functions, t.ex. `https://oyqgxnmwojjjpoubdlfa.supabase.co/functions/v1`. |
| `CRON_SECRET` | `release-expired-orders.yml` | Samma värde som Supabase-secreten `CRON_SECRET` ovan. |
| `VITE_SENTRY_DSN` | `deploy.yml` | Publik Sentry-klientnyckel, bakas in i frontend-bundlen. Samma värde som Supabase-secreten `SENTRY_DSN` och `.env.example`. |
| `SENTRY_AUTH_TOKEN` | `deploy.yml` | Organisationstoken för uppladdning av source maps till Sentry (EU, `de.sentry.io`). Saknas den hoppas uppladdningen över. **Aldrig** en `VITE_`-variabel. Behörighet: Project Read & Write och Release Admin. |

## Checklista innan detta repo kopieras till ett nytt Childproof-projekt

- [ ] Alla värden ovan (utom de avvecklade och de Supabase-hanterade) finns
      sparade i 1Password
- [ ] `PLATFORM_SIE_ACCOUNT_*`/`SIE_ACCOUNT_*`-missmatchen ovan är
      undersökt och åtgärdad (antingen i kod eller i secret-namnen)
- [ ] `ADMIN_PIN`/`ADMIN_SESSION_SECRET` borttagna (`supabase secrets unset`)
- [ ] `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET`/`STRIPE_CONNECT_WEBHOOK_SECRET`
      bytta till Childproof ABs eget Stripe-konto innan Live mode
