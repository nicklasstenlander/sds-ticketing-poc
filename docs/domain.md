# Rideaus adress: rideau.nu

`https://rideau.nu` är Rideaus adress. Den gamla,
`https://biljetter.sollentunadansochscenskola.se`, skickar vidare dit från
ett eget litet repo, `rideau-gamla-adressen`. Länkar i gamla mejl, QR-koder,
inbäddningar och skyltar ska alltid fortsätta fungera.

**Status 2026-12-25:** bytet till `rideau.nu` är gjort. En flytt av webben från
GitHub Pages till Cloudflare är förberedd men inte gjord, se
[cloudflare.md](cloudflare.md).

## Så hänger det ihop

| Del | Var | Värde |
|---|---|---|
| DNS | Loopia | `rideau.nu` har GitHubs fyra A- och fyra AAAA-poster. `www` är CNAME till `nicklasstenlander.github.io.` |
| Webben | Settings → Pages i `sds-ticketing-poc` | Custom domain `rideau.nu`, Enforce HTTPS |
| Gamla adressen | Settings → Pages i `rideau-gamla-adressen` | Custom domain `biljetter.sollentunadansochscenskola.se`, Enforce HTTPS. DNS-posten är oförändrad |
| Länkar från servern | Supabase-secret `FRONTEND_BASE_URL` | `https://rideau.nu` |
| Inloggning | Supabase → Authentication → URL Configuration | Se nedan |
| Köpvillkor | `organizers.terms_url` för SDS | `https://rideau.nu/#/villkor/sds` |
| Avsändare | Supabase-secret `RESEND_FROM` | `Rideau <biljetter@rideau.nu>` |
| Svarsadress | `organizers.contact_email`, annars secreten `SUPPORT_REPLY_TO_EMAIL` | Se `_shared/replyTo.ts` |

**Domänen sätts i Settings → Pages, inte i en fil.** GitHub bryr sig inte om
filen `CNAME` när sidan publiceras med ett eget Actions-flöde, som här
([GitHubs dokumentation](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site)).
`public/CNAME` är därför borttagen.

**GitHub Pages har en domän per repo.** Så fort Rideau får `rideau.nu` slutar
den gamla adressen att svara, tills `rideau-gamla-adressen` har tagit över den.

`www.rideau.nu` skickas till `rideau.nu` av GitHub, när båda DNS-posterna finns.

## Koden är oberoende av adressen

`vite.config.ts` har `base: './'`, så samma bygge fungerar på vilken domän som
helst. Bygger du en absolut adress i frontend: använd
`new URL('vägen', window.location.href).href`, inte
`window.location.origin + import.meta.env.BASE_URL`. `BASE_URL` är bara `"./"`.
Se `embedScriptUrl()` i `src/pages/AdminEmbedPage.tsx`. Vanliga `src` och
`href` löser webbläsaren själv.

På servern byggs alla länkar av `FRONTEND_BASE_URL`. Hårdkoda aldrig adressen.
Undantag: `<link rel="canonical">` i `index.html`.

## Ordning vid bytet

1. **GitHub:** kontots Settings → Pages → Add a domain → `rideau.nu`. Lägg
   TXT-posten hos Loopia och verifiera, innan webbposterna ändras.
2. **Mejl:** Resends poster, DMARC och `info@rideau.nu` hos Loopia.
3. **Svarsadressen:** sätt SDS `contact_email` (SQL nedan) och deploya sedan:
   ```bash
   for f in stripe-webhook retry-confirmation-emails; do
     supabase functions deploy $f --no-verify-jwt --use-api --project-ref oyqgxnmwojjjpoubdlfa
   done
   for f in admin-resend-tickets admin-move-order admin-split-order admin-waitlist; do
     supabase functions deploy $f --use-api --project-ref oyqgxnmwojjjpoubdlfa
   done
   ```
4. **Supabase Auth, Redirect URLs:** lägg till `https://rideau.nu/**` och
   `https://rideau.nu/#/admin/valkommen`. Behåll de gamla. (`/*` räcker inte:
   en ensam `*` matchar inte `/`.)
5. **Loopia, webben:** byt ut A-posterna, lägg till AAAA och `www`. Vänta tills
   de syns.
6. **Merge**, och sätt Custom domain till `rideau.nu` i `sds-ticketing-poc`.
7. **Direkt efter:** sätt Custom domain i `rideau-gamla-adressen` till
   `biljetter.sollentunadansochscenskola.se`.
8. Vänta på certifikaten och slå på Enforce HTTPS i båda. Det kan ta ett dygn.
9. Prova `https://rideau.nu/#/evenemang` och logga in i admin. **Först därefter:**
   skriv upp de gamla värdena, och ändra `FRONTEND_BASE_URL`, `terms_url` och
   Site URL (`https://rideau.nu`).
   ```bash
   supabase secrets set FRONTEND_BASE_URL=https://rideau.nu --project-ref oyqgxnmwojjjpoubdlfa
   ```
10. När Resend visar `rideau.nu` som verifierad: ändra `RESEND_FROM`. Ta inte
    bort den gamla domänen i Resend, för Supabase Auth skickar från den.

Secrets slår igenom direkt, utan ny deploy.

SQL, körs i SQL Editor:

```sql
-- Steg 3
update organizers set contact_email = 'info@sollentunadansochscenskola.se' where slug = 'sds';
-- Steg 9
update organizers set terms_url = 'https://rideau.nu/#/villkor/sds' where slug = 'sds';
```

`orders.terms_url` på gamla ordrar ändras aldrig. Den visar vad kunden godkände.

## Mejlen

`info@rideau.nu` och `biljetter@rideau.nu` är alias i Google Workspace. Båda tar
emot mejl, bekräftat av Nicklas 2026-12-25.

| Poster hos Loopia | Hör till | Används för |
|---|---|---|
| MX och SPF på `@` | Google Workspace | Ta emot och svara på mejl |
| `resend._domainkey` samt `send` och `rsend` | Resend | Mejl från Rideau: biljetter, återbetalningar, väntelista |

Ändra inte posterna på `@` för Resends skull. Resend har sina egna underdomäner,
så de två krockar inte.

`info@rideau.nu` syns på kontaktsidan (`SALES_EMAIL` i
`src/pages/ContactPage.tsx`) för frågor om att sälja via Rideau, och är
`SUPPORT_REPLY_TO_EMAIL` sedan 2026-12-25. Frågor om SDS biljetter går till SDS
`contact_email`.

## Återställning

Gör stegen i den här ordningen. Inget av dem tar bort data.

1. **Länkarna från servern:**
   ```bash
   supabase secrets set FRONTEND_BASE_URL=https://biljetter.sollentunadansochscenskola.se --project-ref oyqgxnmwojjjpoubdlfa
   ```
   ```sql
   update organizers set terms_url = 'https://biljetter.sollentunadansochscenskola.se/#/villkor/sds' where slug = 'sds';
   ```
2. **Supabase Auth:** Site URL tillbaka till
   `https://biljetter.sollentunadansochscenskola.se`. Låt `rideau.nu` stå kvar i
   Redirect URLs.
3. **Mejlen:** `RESEND_FROM` tillbaka till det uppskrivna gamla värdet.
   `SUPPORT_REPLY_TO_EMAIL` var `info@sollentunadansochscenskola.se`.
4. **Webben:** ta bort Custom domain i `rideau-gamla-adressen`. Sätt den direkt
   därefter till `biljetter.sollentunadansochscenskola.se` i
   `sds-ticketing-poc`. Nu slutar `rideau.nu` att svara, även länkar som redan
   skickats dit. Gör därför hellre bara steg 1–3 om webben i sig fungerar.
5. **DNS** behöver inte ändras. Domänen är verifierad hos GitHub, så ingen
   annan kan ta den.

Koden behöver inte backas. Mejlens svarsadress fungerar med båda avsändarna.
