# Demon till Apples granskare

Allt ligger hos demoarrangören (`organizers.is_demo = true`, i dag
Testscenen) och sköts av plattformsadmin under Admin → Skanner → "Demo för
Apples granskare". Servern nekar alla andra med 403.

**En gång, efter migration och deploy**

1. Kör `scripts/sql/create-demo-event.sql`. Den skapar "Rideau Demo Show" i
   maj 2031 med två biljettyper. Biljetterna släpps först samma dag, så
   ingen kan köpa en riktig biljett till demoeventet.
2. Välj Testscenen i admin och tryck **Skapa demobiljetter**: en grupp på
   tre, en enkel och en redan incheckad.
3. Tryck **Ladda ner PDF**. Koderna i PDF:en ändras aldrig.

**Vid inskick till App Store**

1. Tryck **Återställ**, så att biljetterna är i utgångsläget.
2. Tryck **Skapa demokod**. Koden visas en gång, kan lösas in i 60 dagar av
   50 telefoner och ska bara stå i granskningsinformationen till Apple.

**Efter godkännandet:** stäng av koden under "Koder som gäller". Telefoner
som redan har anslutit stängs av för sig, eller med "Stäng av alla".

Demobiljetterna är ordrar med `orders.demo_kind` satt. Databasen ser till att
de aldrig har ett belopp, inte kan avbokas, flyttas eller delas och inte
får något biljettmejl. De syns inte i köparlistan, exporterna eller
statistiken. Skannern hos demoarrangören räknar med dem i antalet biljetter.
Kontrolleras av `scripts/check-demo-e2e.mjs`.
