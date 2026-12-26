# Flytt av webben till Cloudflare Workers

**Status 2026-12-26:** förberett, inte gjort. `rideau.nu` ligger kvar på GitHub
Pages och DNS hos Loopia. Bytet väntar på att app-versionen är klar och på
Nicklas OK. Uppdatera det här stycket när något ändras.

Koden ligger kvar på GitHub. Supabase, Stripe, Resend och Google Workspace
ändras inte. Den gamla adressen, `rideau-gamla-adressen`, ligger också kvar på
GitHub Pages.

## Vad som finns i repot

| Fil | Gör |
|---|---|
| `wrangler.jsonc` | Workern `rideau-web`: bara filerna i `dist/`, ingen serverkod. Domänen står inte här, så att en deploy inte kan flytta den |
| `public/_headers` | CORS för typsnitten, rätt typ på appens länkfil, `noindex` på testadresserna |
| `scripts/check-hosting.mjs` | Jämför en publicerad adress med hur webben ska bete sig. Läser bara |

`.github/workflows/deploy.yml` publicerar till GitHub Pages precis som förut
tills steg 6 är klart.

Skillnader mot GitHub Pages: omdirigeringen till avslutande snedstreck är 307 i
stället för 301, och webbläsaren frågar efter ny version varje gång i stället
för var tionde minut. En felskriven adress ger en tom 404-sida.

Sätt inte `X-Frame-Options` eller `frame-ancestors`. Affischspelaren visas i en
iframe på skyltskärmarna.

## 1. Testadressen

Kräver att `wrangler.jsonc` finns på `main`. Påverkar inte `rideau.nu`.

I Cloudflare: **Workers & Pages → Create → Import a repository**, välj
`sds-ticketing-poc`.

| Inställning | Värde |
|---|---|
| Namn | `rideau-web` |
| Production branch | `main` |
| Build command | `VITE_SENTRY_RELEASE=$WORKERS_CI_COMMIT_SHA npm run build` |
| Deploy command | `npx wrangler@4 deploy` |
| Preview command | `npx wrangler@4 preview` |
| Node-version | 22 |
| Build variables | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_SENTRY_DSN`, samma värden som i GitHub |

`SENTRY_AUTH_TOKEN` läggs in som hemlighet först vid bytet, för GitHub laddar
upp source maps tills dess.

```bash
node scripts/check-hosting.mjs https://rideau-web.<konto>.workers.dev
```

**Testadressen använder den riktiga databasen.** Ett köp där är ett riktigt köp.
Länkar i mejl och tillbaka från Stripe leder till `rideau.nu`.

## 2. DNS-posterna till Cloudflare

Lägg till `rideau.nu` i Cloudflare (Free). Byt inte namnservrar än. Kontrollera
varje rad mot tabellen, för Cloudflares automatiska sökning hittar inte alltid
allt. Avläst 2026-12-26. Jämför också med listan hos Loopia, eftersom poster
under okända namn inte går att se utifrån.

Alla poster ska vara **DNS only** (grått moln), även `rsend`.

| Typ | Namn | Värde |
|---|---|---|
| A | `@` | `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153` |
| AAAA | `@` | `2606:50c0:8000::153`, `2606:50c0:8001::153`, `2606:50c0:8002::153`, `2606:50c0:8003::153` |
| CNAME | `www` | `nicklasstenlander.github.io` |
| MX | `@` | `smtp.google.com`, prioritet 1 |
| TXT | `@` | `v=spf1 include:_spf.google.com ~all` |
| TXT | `@` | `google-site-verification=8DkzOpUTZVQ3nb0FcVhU_wJAqhdfwhgQ6W5MShjS8ow` |
| TXT | `google._domainkey` | Googles DKIM-nyckel, kopiera från Loopia |
| TXT | `_dmarc` | `v=DMARC1; p=none;` |
| TXT | `resend._domainkey` | Resends DKIM-nyckel, kopiera från Resend |
| MX | `send` | `feedback-smtp.eu-west-1.amazonses.com`, prioritet 10 |
| TXT | `send` | `v=spf1 include:amazonses.com ~all` |
| CNAME | `rsend` | `send.forge.rmta.net` |
| TXT | `_github-pages-challenge-nicklasstenlander` | `10a1baafe3abe4b1aa0d5a4c026147` |

Loopia svarar även på påhittade namn (`*`), med sin parkeringssida
`194.9.94.85` och `194.9.94.86`. Ta inte med de posterna.

Kontrollera innan namnservrarna byts, med namnservern som Cloudflare anger:

```bash
for q in "rideau.nu MX" "rideau.nu TXT" "google._domainkey.rideau.nu TXT" \
  "resend._domainkey.rideau.nu TXT" "_dmarc.rideau.nu TXT" "send.rideau.nu MX" \
  "send.rideau.nu TXT" "rsend.rideau.nu CNAME" "rideau.nu A" "rideau.nu AAAA" "www.rideau.nu CNAME"; do
  a=$(dig +short $q @ns1.loopia.se | tr A-Z a-z | sort)
  b=$(dig +short $q @NAMNSERVER.ns.cloudflare.com | tr A-Z a-z | sort)
  [ -n "$a" ] && [ "$a" = "$b" ] && echo "lika  $q" || echo "OLIKA $q"
done
```

## 3. Stäng av DNSSEC hos Loopia

**DNSSEC är på för `rideau.nu`.** Byts namnservrarna medan det är på slutar både
webben och mejlen att fungera för många
([Cloudflare](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/)).

Stäng av det hos Loopia och vänta ett dygn. Svaret ska vara tomt:

```bash
dig +short rideau.nu DS @1.1.1.1
```

## 4. Byt namnservrar hos Loopia

Byt till de två som Cloudflare anger. Webben ligger fortfarande på GitHub, så
inget ska märkas. Låt posterna hos Loopia ligga kvar orörda.

Vänta tills Cloudflare visar domänen som **Active**, och ett dygn till. Prova
sedan att ta emot och skicka mejl på `info@rideau.nu`, och skicka om en biljett
från admin. SPF, DKIM och DMARC ska vara godkända.

## 5. Byt webben

Välj en lugn stund utan biljettsläpp. Webben kan vara borta några minuter.

1. `node scripts/check-hosting.mjs` mot testadressen ska vara helt godkänd, och
   testadressen ska ha samma version som `main`.
2. **SSL/TLS → Edge Certificates:** certifikatet för `rideau.nu` och
   `*.rideau.nu` är Active. Slå på **Always Use HTTPS**.
3. **Rules → Redirect Rules:** mallen "Redirect from WWW to root", 301, med
   sökväg och frågesträng kvar.
4. **DNS:** byt `www` mot en A-post till `192.0.2.0`, **Proxied** (orange moln).
5. **DNS:** ta bort de fyra A- och fyra AAAA-posterna på `@`. Rör inte MX och TXT.
6. Direkt efter: `rideau-web` → **Settings → Domains & Routes → Add → Custom
   domain** → `rideau.nu`.
7. Kontrollera:
   ```bash
   node scripts/check-hosting.mjs https://rideau.nu --domain
   ```
   Prova också inloggning i admin, en inbäddning på en riktig sajt, en gammal
   länk på `biljetter.sollentunadansochscenskola.se`, en skannerkod med
   telefonen och skyltskärmen.

Låt Bot Fight Mode vara av. Apple hämtar appens länkfil automatiskt och får inte
mötas av en kontrollfråga.

## 6. Efteråt

- Slå på DNSSEC i Cloudflare och lägg in DS-posten hos Loopia.
- Integritetstexten: byt GitHub mot Cloudflare som värd för webbplatsen, på
  svenska och engelska. GitHub har kvar den gamla adressens omdirigering.
- Lägg in `SENTRY_AUTH_TOKEN` som hemlighet i Workers Builds.
- Efter två lugna veckor: ta bort `deploy.yml` och Custom domain i GitHub Pages
  för det här repot. Behåll TXT-posten `_github-pages-challenge-…`.
- Uppdatera `docs/domain.md`, `docs/secrets.md` och README avsnitt 7.

## Återställning

- **Fel i en ny version:** Cloudflare → `rideau-web` → **Deployments** →
  Rollback.
- **Fel efter steg 5:** ta bort Custom domain på workern, lägg tillbaka A- och
  AAAA-posterna och CNAME för `www` från tabellen, alla DNS only. GitHub Pages
  har kvar sidan, så länge `deploy.yml` och Custom domain finns kvar där.
  GitHubs certifikat förnyas inte medan domänen pekar på Cloudflare, så den
  här vägen är säker i veckor, inte i månader.
- **Fel efter steg 4:** byt tillbaka till `ns1.loopia.se` och `ns2.loopia.se`.
  Har DNSSEC slagits på i Cloudflare måste DS-posten bort först.
