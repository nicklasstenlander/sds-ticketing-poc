#!/usr/bin/env node
// Skanneranslutning (Rideau 2.0, fas 1): datumregler, koder och svarsformer,
// utan databas och med styrd klocka. Helheten testas i
// check-scanner-access-e2e.mjs.
//
// Kör: node scripts/check-scanner-access.test.mjs  (Node 22.18+)
import { readFileSync } from 'node:fs'
import {
  computeRedeemUntil, isCheckinOpen, isEventInRange, isKeyExpired, isValidDate, nextDate, notTodayMessage, startOfStockholmDay, stockholmDate,
} from '../supabase/functions/_shared/scannerRules.ts'
import { clientIp } from '../supabase/functions/_shared/clientIp.ts'
import {
  formatInviteCode, generateDeviceToken, generateInviteCode, hashClientIp, hashInviteCode, ipBucket, isDeviceToken, normalizeInviteCode,
} from '../supabase/functions/_shared/scannerCodes.ts'
import { buildReasonFields, determineScanOutcome, scanLogResult } from '../supabase/functions/scan-ticket/determineScanOutcome.ts'

let failures = 0
function eq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ` - fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`}`)
  if (!ok) failures++
}
// Svensk tid -> Date, vintertid (+1) om inget annat anges.
const sv = (date, time, offset = '+01:00') => new Date(`${date}T${time}:00${offset}`)

// === Samma dag ===
const show = sv('2026-12-05', '19:00').toISOString()
eq(isCheckinOpen(show, false, sv('2026-12-04', '23:59')), false, 'Kvällen före: stängd')
eq(isCheckinOpen(show, false, sv('2026-12-05', '00:00')), true, 'Från midnatt samma dag: öppen')
eq(isCheckinOpen(show, false, sv('2026-12-05', '23:30')), true, 'Samma kväll: öppen')
eq(isCheckinOpen(show, false, sv('2026-12-06', '02:00')), true, 'Kl. 02:00 natten efter: öppen')
eq(isCheckinOpen(show, false, sv('2026-12-06', '03:59')), true, 'Kl. 03:59 natten efter: öppen')
eq(isCheckinOpen(show, false, sv('2026-12-06', '05:00')), false, 'Kl. 05:00 natten efter: stängd')
eq(isCheckinOpen(show, true, sv('2026-10-01', '12:00')), true, 'Demoarrangör: alltid öppen')
eq(isCheckinOpen(null, true, new Date()), false, 'Utan datum: stängd')
eq(isCheckinOpen(sv('2026-07-05', '00:30', '+02:00').toISOString(), false, sv('2026-07-05', '00:10', '+02:00')), true, 'Sommartid: 00:30 svensk tid hör till rätt dygn')

// === Nyckelns slut ===
eq(isKeyExpired('2026-12-05', sv('2026-12-06', '03:59')), false, 'Nyckeln gäller till 04:00 dagen efter')
eq(isKeyExpired('2026-12-05', sv('2026-12-06', '04:00')), true, 'Nyckeln går ut 04:00')
eq(isKeyExpired('2026-07-05', sv('2026-07-06', '03:59', '+02:00')), false, 'Sommartid: gäller 03:59')
eq(isKeyExpired('2026-07-05', sv('2026-07-06', '04:00', '+02:00')), true, 'Sommartid: går ut 04:00')
eq(isKeyExpired(null, new Date('2099-01-01')), false, 'Tills vidare går aldrig ut')

// === Intervall ===
eq(isEventInRange(show, '2026-12-05', '2026-12-05'), true, 'Samma dag ingår')
eq(isEventInRange(show, '2026-12-06', null), false, 'Före start ingår inte')
eq(isEventInRange(show, '2026-12-01', '2026-12-04'), false, 'Efter slut ingår inte')
eq(isEventInRange(show, '2026-12-01', null), true, 'Tills vidare har inget slut')
eq(isEventInRange(sv('2026-12-06', '00:30').toISOString(), '2026-12-05', '2026-12-05'), false, '00:30 svensk tid hör till nästa dag')

// === Hur länge koden kan lösas in ===
const now = sv('2026-12-05', '12:00')
eq(computeRedeemUntil('2026-12-05', now).toISOString(), sv('2026-12-06', '00:00').toISOString(), 'Kod för i dag: till midnatt')
eq(computeRedeemUntil('2026-12-31', now).toISOString(), sv('2026-12-12', '12:00').toISOString(), 'Högst 7 dagar')
eq(computeRedeemUntil(null, now).toISOString(), sv('2026-12-06', '12:00').toISOString(), 'Tills vidare: 24 timmar')
eq([isValidDate('2026-02-28'), isValidDate('2026-02-30'), isValidDate('5 dec'), isValidDate(null)], [true, false, false, false], 'Datumvalidering')
eq([nextDate('2026-12-31'), stockholmDate(sv('2026-12-05', '00:10')), startOfStockholmDay('2026-07-01')], ['2027-01-01', '2026-12-05', '2026-06-30T22:00:00.000Z'], 'Datumhjälpare')

// === Meddelandet ===
const matinee = sv('2026-12-05', '13:00').toISOString()
eq(notTodayMessage(matinee, sv('2026-12-01', '10:00')), 'Föreställningen är lör 5 dec kl 13:00. Incheckningen öppnar samma dag.', 'Exakt text för en kommande föreställning')
eq(notTodayMessage(matinee, sv('2026-12-07', '10:00')), 'Föreställningen var lör 5 dec kl 13:00. Incheckningen är stängd.', 'Text för en passerad föreställning')

// === scan-ticket: fel dag i kontrollordningen ===
const base = {
  ticketStatus: 'valid', eventStatus: 'published', ticketEventId: 'e1', requestedEventId: 'e1', ticketEventTitle: 'Show', ticketEventStartsAt: matinee,
  orderArchivedAt: null, eventArchivedAt: null, orderStatus: 'paid', checkinOpen: false, now: sv('2026-12-01', '10:00'),
}
const pick = (o) => [o.result, o.reason]
eq(pick(determineScanOutcome(base)), ['invalid', 'not_today'], 'Giltig biljett, fel dag')
eq(pick(determineScanOutcome({ ...base, ticketStatus: 'checked_in' })), ['invalid', 'not_today'], 'Incheckad biljett, fel dag: samma svar')
eq(pick(determineScanOutcome({ ...base, ticketStatus: 'void' })), ['invalid', null], 'Makulerad biljett sägs inte gälla en annan dag')
eq(pick(determineScanOutcome({ ...base, orderStatus: 'cancelled' })), ['invalid', null], 'Avbokad order går före fel dag')
eq(pick(determineScanOutcome({ ...base, requestedEventId: 'e2' })), ['invalid', 'wrong_event'], 'Fel föreställning går före fel dag')
eq(pick(determineScanOutcome({ ...base, checkinOpen: true })), ['ok', null], 'Giltig biljett, rätt dag')
eq(pick(determineScanOutcome({ ...base, checkinOpen: undefined })), ['invalid', 'not_today'], 'Saknad dagkontroll släpper inte in')
eq(buildReasonFields({ reason: 'not_today', ticketEventId: 'e1', ticketEventStartsAt: matinee }), { reason: 'not_today', ticket_event_id: null, ticket_event_starts_at: null }, 'not_today lämnar inte ut ticket_event_id')
eq(scanLogResult(determineScanOutcome(base)), 'not_today', "Loggas som 'not_today'")

// === Koder och nycklar ===
const codes = Array.from({ length: 2000 }, generateInviteCode)
eq(codes.every((c) => /^[0-9A-HJKMNP-TV-Z]{8}$/.test(c)), true, 'Koder: 8 tecken Crockford')
eq(new Set(codes).size, 2000, 'Koder: inga dubbletter bland 2000')
eq(new Set(codes.join('')).size, 32, 'Koder: hela alfabetet används')
eq(formatInviteCode('ABCDEFGH'), 'ABCD-EFGH', 'Visas som ABCD-EFGH')
eq(normalizeInviteCode(' abcd–efgh '), 'ABCDEFGH', 'Gemener, mellanslag och tankstreck')
eq(normalizeInviteCode('oOiI-lL01'), '00111101', 'O -> 0, I och L -> 1')
eq([isDeviceToken(generateDeviceToken()), isDeviceToken('rsk_kort'), generateDeviceToken().length], [true, false, 68], 'Nyckelns format (256 bitar)')
eq((await hashInviteCode('s1', 'ABCDEFGH')) === (await hashInviteCode('s2', 'ABCDEFGH')), false, 'Kodens hash beror på serverhemligheten')
eq([ipBucket('2001:db8::1'), ipBucket('2001:0db8:0:0:ffff::2'), ipBucket('198.51.100.7')], ['2001:db8:0:0::/64', '2001:db8:0:0::/64', '198.51.100.7'], 'IPv6 spärras per /64')
eq((await hashClientIp('s', '198.51.100.7')).includes('198'), false, 'IP-hashen innehåller inte adressen')
eq(clientIp(new Request('http://x', { headers: { 'x-forwarded-for': '1.1.1.1' } })), null, 'x-forwarded-for används aldrig')

// === Kontraktet i docs ===
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const doc = JSON.parse(read('docs/scanner-access.example.json'))
const keys = (o) => Object.keys(o).sort()
const scanKeys = keys(JSON.parse(read('docs/scan-response.example.json')).normal_ticket)
eq(keys(doc.connect_ok.body), ['date_from', 'date_to', 'device_id', 'organizer', 'token'], 'docs: scanner-connect')
eq(isDeviceToken(doc.connect_ok.body.token), false, 'docs: exempelnyckeln är uppenbart påhittad')
eq(keys(doc.list_events.body), ['access', 'events'], 'docs: list-events')
eq(doc.list_events.body.events.every((e) => typeof e.checkin_open === 'boolean'), true, 'docs: checkin_open')
eq(keys(doc.scan_not_today.body), scanKeys, 'docs: not_today har samma nycklar som övriga skanningssvar')
eq(doc.scan_not_today.body.message, notTodayMessage(doc.list_events.body.events[1].date, new Date(doc._now)), 'docs: not_today-texten är den servern skriver')
const outside = doc.scan_wrong_event_outside_days.body
eq(keys(outside), scanKeys, 'docs: biljett utanför telefonens dagar')
eq([outside.holder_name, isEventInRange(outside.ticket_event_starts_at, doc.connect_ok.body.date_from, doc.connect_ok.body.date_to)], [null, false], 'docs: namnet är dolt och dagen ligger utanför')
eq(outside.message, determineScanOutcome({ ...base, requestedEventId: 'e2', ticketEventTitle: outside.event_title, ticketEventStartsAt: outside.ticket_event_starts_at }).message, 'docs: texten är den servern skriver')
eq(keys(doc.scan_unknown_or_other_organizer.body), scanKeys, 'docs: okänd kod')
const config = read('supabase/config.toml')
for (const [name, verify] of [['scanner-connect', false], ['scanner-disconnect', false], ['admin-scanner-access', true]]) {
  eq(config.includes(`[functions.${name}]\nverify_jwt = ${verify}`), true, `config.toml: ${name}`)
}

console.log(failures ? `\n${failures} test(er) misslyckades` : '\nAlla tester gick igenom')
process.exit(failures ? 1 : 0)
