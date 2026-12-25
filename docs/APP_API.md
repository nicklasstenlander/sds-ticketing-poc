# API för Rideau-appen

Publika anrop (ingen inloggning, `verify_jwt = false`). Exempel:
`docs/app-events.example.json` och `docs/order-status.example.json`.
Kontraktet står i `scripts/app-contract.mjs` och skyddas av
`scripts/check-app-contract.mjs`. Bara tillägg är tillåtna: fält byter
aldrig namn eller betydelse.

Tider är UTC utan millisekunder, priser är öre inklusive moms. Servern
avgör pris, försäljningsstatus och om en biljett är giltig.

## `GET app-events`

Kommande publicerade event från alla aktiva arrangörer, sorterade på tid,
högst 200. Demoarrangörer (`organizers.is_demo`) finns aldrig i listan.

- `from_price_ore`: lägsta pris över 0, `null` om det bara finns
  gratisbiljetter eller inga biljettyper.
- `to_price_ore`: högsta pris. `null` betyder att eventet inte har några
  biljettyper ännu och inte går att köpa.
- `free_ticket_names`: namnen på gratisbiljetterna.
- `sales_state`: `upcoming` (släpps `sales_open_at`), `open`, `sold_out`
  eller `ended`. Listan innehåller aldrig `ended`.
- `low_stock`: "få kvar", samma regel som webben. Bara vid `open`.
- `web_url`: köpsidan på webben.
- `category`: kategorins kod, eller `null`. Koder i dag: `dance`, `theatre`,
  `musical_show`, `music`, `comedy`, `sport`, `talk` och `other`. Nya kan
  tillkomma, så en okänd kod får aldrig ge fel i appen.
- `category_label`: kategorins svenska namn, eller `null`. Visa alltid det
  här namnet, så att nya kategorier fungerar utan ny appversion.
- `city`: orten, eller `null`. Samma ort har samma stavning hos alla
  arrangörer. `venue` är lokalen och är fritext.
- `family_friendly`: `true` visas som "Passar barn". `false` betyder bara att
  arrangören inte har kryssat i rutan.
- `server_time`: använd den för nedräkning, inte telefonens klocka.

## `GET app-events?slug=<slug>`

`{ event, server_time }`: samma fält samt `description`, `ticket_types`
(i visningsordning), `max_tickets` per köp, `service_fee_ore` per biljett,
`terms_url`, `legal_name` och `org_number`. Fungerar även för demoevent och
för event som har börjat (`ended`). Finns `terms_url` måste köparen godkänna
villkoren (`accepted_terms: true` i `create-order`). Annars
404 `EVENT_NOT_FOUND`.

## `POST create-order`

Skicka `client: "app"` från appen. Då leder tillbaka-länken på Stripes
betalsida till `/kop-avbrutet/`, som ber köparen stänga fönstret, i stället
för till webbens köpsida. Utan fältet, eller med ett annat värde, är allt
som förut. Svaret och `success_url` är desamma i båda fallen.

Svar: `{ checkout_url, order_id, expires_at }`. `expires_at` är när
betalsidan slutar gälla. Fel: `{ error, code }`, där `error` är text att
visa och `code` är stabil. `SALES_NOT_OPEN` har även `sales_open_at`.

| `code` | Betyder |
|---|---|
| `NAME_REQUIRED`, `EMAIL_INVALID` | Fel i formuläret |
| `CART_EMPTY`, `TOO_MANY_TICKETS` | Inga eller för många biljetter |
| `TERMS_NOT_ACCEPTED` | Villkoren måste godkännas |
| `DISCOUNT_INVALID` | Rabattkoden gäller inte |
| `FREE_NEEDS_PAID`, `FREE_LIMIT` | Reglerna för gratisbiljetter |
| `SOLD_OUT` | Platserna räcker inte |
| `SALES_NOT_OPEN`, `EVENT_ENDED` | Inte släppt, eller redan börjat |
| `EVENT_NOT_FOUND`, `TICKET_TYPE_NOT_FOUND` | Hämta eventet på nytt |
| `PAYMENTS_UNAVAILABLE` | Arrangören kan inte ta betalt än |
| `PAYMENT_ERROR` | Betalsidan kunde inte skapas, försök igen |
| `INVALID_REQUEST`, `SERVER_ERROR` | Fel i anropet eller på servern |

Behandla en okänd kod som ett allmänt fel och visa `error`.

## `GET order-status?order_id=<uuid>`

Order-id:t är nyckeln till biljetterna: logga det aldrig och skicka det
aldrig till Sentry. Svaret innehåller aldrig namn, e-post eller betalning.

- `status`: `pending`, `paid`, `expired` eller `cancelled` (återbetald).
  `tickets` finns bara vid `paid`, annars `null`.
- `tickets[].status`: `valid` eller `checked_in`. En flyttad order visar de
  nya koderna och den nya tiden.
- `tickets[].is_free`: `null` betyder okänt (köp före oktober 2026).
- `event.status`: `cancelled` betyder inställt, även om ordern är `paid`.
- `related_orders`: order-id för delar som har brutits ut ur ordern och har
  samma köparadress. Delar som lämnats över till någon annan syns aldrig.

## Länkar till appen

`https://<webbadressen>/app/biljett/#order=<uuid>` öppnar biljetten i appen.
Utan appen leder sidan till bekräftelsesidan på webben. Order-id:t ligger
efter `#` så att det inte hamnar i serverloggar. Appen kopplas genom
`public/.well-known/apple-app-site-association`, som bara gäller `/app/`.

Knappen "Visa i Rideau-appen" i biljettmejlen styrs av
`APP_LINKS_ENABLED` (avstängd tills den är exakt `true`).
