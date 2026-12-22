#!/usr/bin/env node
// Tester för "Släpp in hela gruppen" (2026-12-07): de rena hjälpfunktionerna
// i scan-ticket, nekandekartan i admit-group och att filerna hänger ihop
// (migration, config.toml, dokumentation). SQL-funktionen admit_group() i
// sig testas mot en riktig databas, se PR-beskrivningen.
//
// Kör: node scripts/check-admit-group.test.mjs  (Node 22.18+, typborttagning)
import { readFileSync } from 'node:fs'
import { computeGroupCounts, groupAdmitMessage } from '../supabase/functions/scan-ticket/determineScanOutcome.ts'
import { ADMIT_GROUP_DENIALS, denialResponse } from '../supabase/functions/admit-group/denials.ts'

let failures = 0
function eq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} - fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`)
  if (!ok) failures++
}
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

// group_size / group_remaining
eq(computeGroupCounts(['checked_in', 'valid', 'valid']), { group_size: 3, group_remaining: 2 }, 'Order om 3, A incheckad -> 3 / 2 kvar')
eq(computeGroupCounts(['checked_in', 'checked_in', 'checked_in']), { group_size: 3, group_remaining: 0 }, 'Alla incheckade -> 0 kvar')
eq(computeGroupCounts(['checked_in']), { group_size: 1, group_remaining: 0 }, 'Order med en biljett -> 1 / 0 (ingen knapp)')
eq(computeGroupCounts(['checked_in', 'void', 'valid']), { group_size: 2, group_remaining: 1 }, 'void räknas varken i storlek eller kvarvarande')
eq(computeGroupCounts([]), { group_size: 0, group_remaining: 0 }, 'Tom lista')

// Meddelandet, alltid Stockholmstid (vintertid UTC+1, sommartid UTC+2)
eq(groupAdmitMessage('2026-12-06T13:22:05Z'), 'Insläppt med gruppen kl 14:22', 'Vintertid: 13:22Z -> kl 14:22')
eq(groupAdmitMessage('2026-07-06T12:22:05Z'), 'Insläppt med gruppen kl 14:22', 'Sommartid: 12:22Z -> kl 14:22')
eq(groupAdmitMessage('2026-12-06T08:05:00Z'), 'Insläppt med gruppen kl 09:05', 'Inledande nolla')
eq(groupAdmitMessage(null), 'Insläppt med gruppen', 'Utan tid')

// Nekanden
eq(denialResponse('TICKET_NOT_FOUND').status, 404, 'Okänd kod -> 404')
for (const code of ['WRONG_EVENT', 'ARCHIVED', 'EVENT_CANCELLED', 'ORDER_CANCELLED', 'TICKET_VOID', 'NOT_CHECKED_IN']) {
  eq(denialResponse(code).status, 409, `${code} -> 409`)
  eq(denialResponse(code).body.code, code, `${code} -> code i svaret`)
}
eq(denialResponse('NÅGOT_NYTT').status, 409, 'Okänd nekandekod nekas (409), tolkas aldrig som lyckad')

// Varje nekandekod som SQL-funktionen kan ge finns i kartan.
const sql = read('supabase/migrations/20261222144343_scanner_access.sql').split('create function admit_group(')[1]
const sqlCodes = [...sql.matchAll(/'denied', '([A-Z_]+)'/g)].map((m) => m[1])
eq([...new Set(sqlCodes)].sort(), Object.keys(ADMIT_GROUP_DENIALS).sort(), 'admit_group() och denials.ts har exakt samma nekandekoder')

// Sammanhang: ingen void/andra event rörs, loggning, låsning
eq(/where order_id = v_ticket\.order_id\s+and event_id = v_ticket\.event_id\s+and status = 'valid'/.test(sql), true, 'Bara valid på samma order och event checkas in')
eq(sql.includes("'group_ok', v_ticket.id, p_scanner_device_id"), true, "Loggar result 'group_ok' med via_ticket_id = skannad biljett")
eq(/grant execute on function admit_group\(text, text, uuid, uuid, uuid\) to service_role/.test(sql), true, 'Låst till service_role')
eq(read('supabase/config.toml').includes('[functions.admit-group]\nverify_jwt = false'), true, 'admit-group i config.toml (verify_jwt = false)')

const scan = read('supabase/functions/scan-ticket/index.ts')
eq(scan.includes('group_size: groupSize') && scan.includes('group_remaining: groupRemaining'), true, 'scan-ticket svarar med group_size/group_remaining')
eq(scan.includes('group_size: null,\n      group_remaining: null,'), true, 'Okänd kod ger också fälten (null)')

if (failures) {
  console.log(`\n${failures} test(er) misslyckades`)
  process.exit(1)
}
console.log('\nAlla tester gick igenom')
