// Kontroller för export-sales läge "Stripe-avgifter" (scope=payouts,
// ordern 2026-12-14) och #RAR-raden från _shared/fiscalYear.ts.
//
// Rena funktioner, ingen Stripe/DB. Kör:
//   deno run scripts/check-stripe-fees-export.ts

import { arrivalSieDate, buildFeesSie, summarizePayout } from '../supabase/functions/export-sales/stripeFees.ts'
import type { BalanceTransactionLike, PayoutLike } from '../supabase/functions/export-sales/stripeFees.ts'
import { fiscalYearFor, sieRarLine } from '../supabase/functions/_shared/fiscalYear.ts'
import { encodeCp437 } from '../supabase/functions/_shared/cp437.ts'

let failures = 0
function assertEqual(actual: unknown, expected: unknown, label: string) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ` - fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`}`)
  if (!ok) failures++
}

// 2026-11-09 00:00 UTC, som Stripe sätter arrival_date.
const NOV_9 = Date.UTC(2026, 10, 9) / 1000

function payout(amount: number, extra: Partial<PayoutLike> = {}): PayoutLike {
  return {
    id: 'po_test1',
    amount,
    currency: 'sek',
    arrival_date: NOV_9,
    status: 'paid',
    automatic: true,
    reconciliation_status: 'completed',
    ...extra,
  }
}

function charge(id: string, amount: number, fee: number, type = 'charge'): BalanceTransactionLike {
  return { id, type, amount, fee, currency: 'sek', source: `ch_${id}`, fee_details: fee ? [{ amount: fee, type: 'stripe_fee' }] : [] }
}
function refund(id: string, amount: number, type = 'refund'): BalanceTransactionLike {
  return { id, type, amount: -amount, fee: 0, currency: 'sek', source: `re_${id}`, fee_details: [] }
}
const payoutTxn = (amount: number): BalanceTransactionLike => ({
  id: 'txn_po', type: 'payout', amount: -amount, fee: 0, currency: 'sek', source: 'po_test1', fee_details: [],
})

// --- Datum ---
assertEqual(arrivalSieDate(NOV_9), '20261109', 'arrival_date 00:00 UTC blir samma svenska datum')
assertEqual(arrivalSieDate(Date.UTC(2026, 6, 1, 22, 30) / 1000), '20260702', 'sommartid: 22:30 UTC är nästa svenska dag')

// --- Normalfall: köp, återbetalning, avgifter ---
{
  // 3 köp à 250 kr (avgift 4,63 kr), ett köp via typen payment, en återbetalning 250 kr.
  const txns = [
    payoutTxn(0), // utbetalningens egen rad ska hoppas över
    charge('a', 25000, 463),
    charge('b', 25000, 463),
    charge('c', 25000, 463, 'payment'),
    refund('r', 25000, 'payment_refund'),
  ]
  const expected = 75000 - 25000 - 3 * 463
  const res = summarizePayout(payout(expected), txns)
  assertEqual(res.ok, true, 'normal utbetalning godkänns')
  if (res.ok) {
    assertEqual(
      [res.summary.purchasesOre, res.summary.refundsOre, res.summary.feesOre, res.summary.payoutOre, res.summary.date],
      [75000, 25000, 1389, expected, '20261109'],
      'köp, återbetalningar, avgifter, belopp och datum',
    )
    assertEqual([res.summary.purchaseCount, res.summary.refundCount], [3, 1], 'antal köp och återbetalningar')
  }
}

// --- Kontrollen på öret ---
{
  const res = summarizePayout(payout(25000 - 463 + 1), [charge('a', 25000, 463)])
  assertEqual(res.ok, false, 'ett öres avvikelse nekas')
  if (!res.ok) assertEqual(res.problems[0].includes('men utbetalningen är'), true, 'avvikelsen förklaras')
}

// --- Andra typer nekas och listas ---
{
  const txns = [
    charge('a', 25000, 463),
    { id: 'txn_adj', type: 'adjustment', amount: -1500, fee: 0, currency: 'sek', source: 'du_1', fee_details: [] },
    { id: 'txn_dsp', type: 'dispute', amount: -25000, fee: 0, currency: 'sek', source: 'dp_1', fee_details: [] },
  ]
  const res = summarizePayout(payout(0), txns)
  assertEqual(res.ok, false, 'adjustment/dispute nekar exporten')
  if (!res.ok) {
    assertEqual(res.problems.length, 2, 'båda posterna listas, och ingen extra summafel-rad')
    assertEqual(res.problems.some((p) => p.includes('txn_adj') && p.includes('adjustment')), true, 'adjustment listas med id')
    assertEqual(res.problems.some((p) => p.includes('txn_dsp') && p.includes('dispute')), true, 'dispute listas med id')
  }
}

// --- Avgiftstyper utöver stripe_fee nekas ---
{
  const t: BalanceTransactionLike = {
    id: 'txn_app', type: 'payment', amount: 25000, fee: 963, currency: 'sek', source: 'py_1',
    fee_details: [{ amount: 463, type: 'stripe_fee' }, { amount: 500, type: 'application_fee' }],
  }
  const res = summarizePayout(payout(25000 - 963), [t])
  assertEqual(res.ok, false, 'application_fee nekas')
}

// --- Manuell / ej avstämd utbetalning, fel valuta ---
assertEqual(summarizePayout(payout(0, { automatic: false }), []).ok, false, 'manuell utbetalning nekas')
assertEqual(summarizePayout(payout(0, { reconciliation_status: 'in_progress' }), []).ok, false, 'ej avstämd utbetalning nekas')
assertEqual(summarizePayout(payout(0, { currency: 'eur' }), []).ok, false, 'annan valuta nekas')

// --- SIE ---
{
  const summaries = [
    { payoutId: 'po_B', date: '20261116', payoutOre: 100, purchasesOre: 563, refundsOre: 0, feesOre: 463, purchaseCount: 1, refundCount: 0 },
    { payoutId: 'po_A', date: '20261109', payoutOre: 6606484, purchasesOre: 6700000, refundsOre: 0, feesOre: 93516, purchaseCount: 10, refundCount: 0 },
    { payoutId: 'po_C', date: '20261123', payoutOre: 0, purchasesOre: 0, refundsOre: 0, feesOre: 0, purchaseCount: 0, refundCount: 0 },
  ]
  const rar = sieRarLine(['20261109', '20261116'], '20261109')
  assertEqual(rar.ok && rar.line, '#RAR 0 20260401 20261231', 'november 2026 hör till det förkortade året')
  const sie = buildFeesSie(summaries, { clearing: '1581', fees: '6570' }, rar.ok ? rar.line : '', '20261214')
  const expected = [
    '#VER A 1 20261109 "Stripe-avgifter po_A"',
    '{',
    '  #TRANS 6570 {} 935.16',
    '  #TRANS 1581 {} -935.16',
    '}',
    '#VER A 2 20261116 "Stripe-avgifter po_B"',
    '{',
    '  #TRANS 6570 {} 4.63',
    '  #TRANS 1581 {} -4.63',
    '}',
  ].join('\n')
  assertEqual(sie.includes(expected), true, 'verifikationer i datumordning, serie A, debet 6570 / kredit 1581')
  assertEqual(sie.includes('po_C'), false, 'utbetalning utan avgifter ger ingen verifikation')
  assertEqual(sie.includes('1930'), false, 'ingen rad mot bankkontot')
  const bytes = encodeCp437(sie)
  assertEqual(bytes.includes(0x84), true, 'CP437: "ä" i "Avräkning" blir 0x84')
}

// --- Räkenskapsår ---
assertEqual(fiscalYearFor('20250315'), { from: '20240401', to: '20250331' }, '2025-03-15 → 2024/25')
assertEqual(fiscalYearFor('20260331'), { from: '20250401', to: '20260331' }, '2026-03-31 → 2025/26')
assertEqual(fiscalYearFor('20261231'), { from: '20260401', to: '20261231' }, '2026-12-31 → förkortat år')
assertEqual(fiscalYearFor('20270101'), { from: '20270101', to: '20271231' }, '2027 → kalenderår')
assertEqual(fiscalYearFor('20281005'), { from: '20280101', to: '20281231' }, '2028 → kalenderår')
assertEqual(sieRarLine([], '20270115').ok && (sieRarLine([], '20270115') as { line: string }).line, '#RAR 0 20270101 20271231', 'tom export använder periodens första dag')
assertEqual(sieRarLine(['20261228', '20270104'], '20261228').ok, false, 'export över årsskiftet 2026/27 nekas')
assertEqual(sieRarLine(['20260320', '20260405'], '20260320').ok, false, 'export över årsskiftet 2026-03-31 nekas')

if (failures > 0) {
  console.error(`\n${failures} kontroll(er) misslyckades.`)
  Deno.exit(1)
}
console.log('\nAlla kontroller OK.')
