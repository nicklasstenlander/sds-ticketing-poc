// Läget "Stripe-avgifter" i export-sales (scope=payouts).
//
// En verifikation per Stripe-utbetalning: debet avgiftskonto (6570) /
// kredit avräkningskonto (1581), avgiftsbeloppet utan moms. Ingen rad mot
// bankkontot - bankkopplingen i Fortnox bokar själva utbetalningen
// (1930 mot 1581). Sammanställningen per utbetalning (belopp till bank,
// köp, återbetalningar, avgifter) skickas med så bankbokningarna kan
// stämmas av mot den.
//
// Varje utbetalning kontrolleras innan något bokförs:
//   - bara balanstransaktioner av typen köp (charge/payment) och
//     återbetalning (refund/payment_refund) är tillåtna, plus
//     utbetalningens egen payout-rad. Andra typer (adjustment, dispute,
//     application_fee m.fl.) nekar exporten och listas.
//   - avgifterna är summan av fee_details med typen stripe_fee. Andra
//     avgiftstyper (application_fee, tax) nekar exporten.
//   - köp - återbetalningar - avgifter ska vara exakt utbetalningens
//     amount, på öret.
//
// Funktionerna här är rena (ingen Stripe/DB) och testas i
// scripts/check-stripe-fees-export.ts. Hämtningen mot Stripe ligger i
// fetchPayoutsWithTransactions längst ned.

import type Stripe from 'npm:stripe@17'

export interface PayoutLike {
  id: string
  amount: number
  currency: string
  arrival_date: number
  status: string
  automatic: boolean
  reconciliation_status?: string
}

export interface BalanceTransactionLike {
  id: string
  type: string
  amount: number
  fee: number
  currency: string
  source: string | { id: string } | null
  fee_details: { amount: number; type: string }[]
}

export interface PayoutSummary {
  payoutId: string
  /** ÅÅÅÅMMDD, svensk tid */
  date: string
  payoutOre: number
  purchasesOre: number
  refundsOre: number
  feesOre: number
  purchaseCount: number
  refundCount: number
}

export type SummarizeResult = { ok: true; summary: PayoutSummary } | { ok: false; problems: string[] }

const PURCHASE_TYPES = new Set(['charge', 'payment'])
const REFUND_TYPES = new Set(['refund', 'payment_refund'])

const stockholmDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** arrival_date (Unix-sekunder) som SIE-datum ÅÅÅÅMMDD i svensk tid. */
export function arrivalSieDate(arrivalDate: number): string {
  return stockholmDateFmt.format(new Date(arrivalDate * 1000)).replace(/-/g, '')
}

function sourceId(source: BalanceTransactionLike['source']): string | null {
  if (!source) return null
  return typeof source === 'string' ? source : source.id
}

function kr(ore: number): string {
  return (ore / 100).toFixed(2)
}

export function summarizePayout(payout: PayoutLike, txns: BalanceTransactionLike[]): SummarizeResult {
  const problems: string[] = []
  const label = payout.id

  if (payout.currency !== 'sek') problems.push(`${label}: valutan är ${payout.currency.toUpperCase()}, inte SEK.`)
  if (!payout.automatic) {
    problems.push(`${label}: manuell utbetalning - Stripe kan inte lista vilka transaktioner den innehåller.`)
  }
  if (payout.reconciliation_status && payout.reconciliation_status !== 'completed') {
    problems.push(`${label}: Stripe har inte stämt av utbetalningen än (${payout.reconciliation_status}).`)
  }

  let purchasesOre = 0
  let refundsOre = 0
  let feesOre = 0
  let purchaseCount = 0
  let refundCount = 0

  for (const t of txns) {
    if (t.type === 'payout' && sourceId(t.source) === payout.id) continue

    if (t.currency !== 'sek') {
      problems.push(`${label}: ${t.id} (${t.type}) är i ${t.currency.toUpperCase()}.`)
      continue
    }
    if (PURCHASE_TYPES.has(t.type)) {
      purchasesOre += t.amount
      purchaseCount += 1
    } else if (REFUND_TYPES.has(t.type)) {
      refundsOre += -t.amount
      refundCount += 1
    } else {
      problems.push(`${label}: ${t.id} har typen ${t.type} (${kr(t.amount)} kr), som exporten inte hanterar.`)
      continue
    }

    for (const fd of t.fee_details ?? []) {
      if (fd.type === 'stripe_fee') feesOre += fd.amount
      else problems.push(`${label}: ${t.id} har en avgift av typen ${fd.type} (${kr(fd.amount)} kr), som exporten inte hanterar.`)
    }
    const detailSum = (t.fee_details ?? []).reduce((s, fd) => s + fd.amount, 0)
    if (detailSum !== t.fee) {
      problems.push(`${label}: ${t.id} har fee ${kr(t.fee)} kr men avgiftsraderna summerar till ${kr(detailSum)} kr.`)
    }
  }

  if (problems.length === 0) {
    const computed = purchasesOre - refundsOre - feesOre
    if (computed !== payout.amount) {
      problems.push(
        `${label}: köp ${kr(purchasesOre)} − återbetalningar ${kr(refundsOre)} − avgifter ${kr(feesOre)} = ${kr(computed)} kr, men utbetalningen är ${kr(payout.amount)} kr.`,
      )
    }
  }

  if (problems.length > 0) return { ok: false, problems }
  return {
    ok: true,
    summary: {
      payoutId: payout.id,
      date: arrivalSieDate(payout.arrival_date),
      payoutOre: payout.amount,
      purchasesOre,
      refundsOre,
      feesOre,
      purchaseCount,
      refundCount,
    },
  }
}

export interface FeeAccounts {
  clearing: string
  fees: string
}

/** SIE4-text (före CP437-kodning). rarLine kommer från _shared/fiscalYear.ts. */
export function buildFeesSie(
  summaries: PayoutSummary[],
  accounts: FeeAccounts,
  rarLine: string,
  genDate: string,
): string {
  const header = [
    '#FLAGGA 0',
    '#PROGRAM "SDS Biljetter" 1.0',
    '#FORMAT PC8',
    `#GEN ${genDate}`,
    '#SIETYP 4',
    '#FNAMN "Moon Movements AB"',
    rarLine,
    `#KONTO ${accounts.clearing} "Avräkning Stripe"`,
    `#KONTO ${accounts.fees} "Bankkostnader Stripe"`,
  ]

  const verifications: string[] = []
  let serial = 1
  for (const s of [...summaries].sort((a, b) => a.date.localeCompare(b.date) || a.payoutId.localeCompare(b.payoutId))) {
    // En utbetalning utan avgifter ger ingen verifikation (0 = 0 är bara
    // brus), men den finns kvar i sammanställningen.
    if (s.feesOre === 0) continue
    verifications.push(
      [
        `#VER A ${serial} ${s.date} "Stripe-avgifter ${s.payoutId}"`,
        '{',
        `  #TRANS ${accounts.fees} {} ${kr(s.feesOre)}`,
        `  #TRANS ${accounts.clearing} {} ${kr(-s.feesOre)}`,
        '}',
      ].join('\n'),
    )
    serial += 1
  }

  return [...header, '', ...verifications, ''].join('\n')
}

/**
 * Hämtar betalda utbetalningar med arrival_date i [fromSec, toSecExclusive)
 * och alla balanstransaktioner i varje, med paginering. stripeAccount är
 * arrangörens Connect-konto, eller undefined för plattformskontot
 * (payment_mode='direct').
 */
export async function fetchPayoutsWithTransactions(
  stripe: Stripe,
  fromSec: number,
  toSecExclusive: number,
  stripeAccount: string | undefined,
): Promise<{ payout: PayoutLike; txns: BalanceTransactionLike[] }[]> {
  const opts = stripeAccount ? { stripeAccount } : undefined
  const payouts: Stripe.Payout[] = []
  for await (const p of stripe.payouts.list(
    { status: 'paid', arrival_date: { gte: fromSec, lt: toSecExclusive }, limit: 100 },
    opts,
  )) {
    payouts.push(p)
  }

  const result: { payout: PayoutLike; txns: BalanceTransactionLike[] }[] = []
  for (const payout of payouts) {
    const txns: BalanceTransactionLike[] = []
    if (payout.automatic) {
      for await (const t of stripe.balanceTransactions.list({ payout: payout.id, limit: 100 }, opts)) {
        txns.push(t as unknown as BalanceTransactionLike)
      }
    }
    result.push({ payout: payout as unknown as PayoutLike, txns })
  }
  return result
}
