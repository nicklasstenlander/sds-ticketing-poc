// Räkenskapsår för SIE-exporternas #RAR-rad.
//
// Moon Movements AB:s räkenskapsår enligt Fortnox (hämtat 2026-12-14):
//   2024-04-01 – 2025-03-31
//   2025-04-01 – 2026-03-31
//   2026-04-01 – 2026-12-31  (förkortat, omläggning till kalenderår)
//   2027-01-01 – 2027-12-31  och därefter kalenderår
//
// Fortnox importerar en SIE-fil mot det räkenskapsår som #RAR 0 anger, så
// raden måste vara bolagets verkliga år, inte "1 jan – 31 dec" för varje
// år som råkar förekomma. Spänner en export över två räkenskapsår nekas den
// hellre än att en fil med fel #RAR skapas - perioden delas då upp vid
// årsskiftet.
//
// Tabellen gäller ett bolag. Den dag fler arrangörer exporterar SIE behöver
// räkenskapsåret ligga per arrangör (samma begränsning som kontonumren i
// SIE_ACCOUNT_*, se README).

export interface FiscalYear {
  /** ÅÅÅÅMMDD */
  from: string
  /** ÅÅÅÅMMDD */
  to: string
}

const KNOWN_FISCAL_YEARS: FiscalYear[] = [
  { from: '20240401', to: '20250331' },
  { from: '20250401', to: '20260331' },
  { from: '20260401', to: '20261231' },
]

/** Räkenskapsåret som ett SIE-datum (ÅÅÅÅMMDD) hör till. */
export function fiscalYearFor(sieDate: string): FiscalYear {
  const known = KNOWN_FISCAL_YEARS.find((fy) => sieDate >= fy.from && sieDate <= fy.to)
  if (known) return known
  const year = Number(sieDate.slice(0, 4))
  if (sieDate >= '20270101') return { from: `${year}0101`, to: `${year}1231` }
  // Före den första kända raden: brutet år april–mars, som bolaget hade då.
  const startYear = Number(sieDate.slice(4, 6)) >= 4 ? year : year - 1
  return { from: `${startYear}0401`, to: `${startYear + 1}0331` }
}

export type RarResult = { ok: true; line: string; fiscalYear: FiscalYear } | { ok: false; error: string }

/**
 * #RAR 0-raden för en SIE-fil vars verifikationer har datumen `dates`
 * (ÅÅÅÅMMDD). Utan verifikationer används `fallbackDate` (periodens första
 * dag eller dagens datum). Nekar om datumen hör till mer än ett räkenskapsår.
 */
export function sieRarLine(dates: string[], fallbackDate: string): RarResult {
  const years = new Map<string, FiscalYear>()
  for (const date of dates.length ? dates : [fallbackDate]) {
    const fy = fiscalYearFor(date)
    years.set(fy.from, fy)
  }
  if (years.size > 1) {
    const list = [...years.values()]
      .sort((a, b) => a.from.localeCompare(b.from))
      .map((fy) => `${formatSieDate(fy.from)} – ${formatSieDate(fy.to)}`)
      .join(', ')
    return {
      ok: false,
      error: `Exporten spänner över flera räkenskapsår (${list}). Dela upp perioden vid årsskiftet.`,
    }
  }
  const fiscalYear = [...years.values()][0]
  return { ok: true, line: `#RAR 0 ${fiscalYear.from} ${fiscalYear.to}`, fiscalYear }
}

function formatSieDate(d: string): string {
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`
}
