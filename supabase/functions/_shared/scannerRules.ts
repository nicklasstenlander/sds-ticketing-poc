// Datumregler för skannernycklar (Rideau 2.0, fas 1). Rena funktioner utan
// databas, testade i scripts/check-scanner-access.test.mjs. Alla datum är
// svenska kalenderdagar ("ÅÅÅÅ-MM-DD"), oavsett serverns tidszon.
import { stockholmWallClockToUtcIso } from './stockholmTime.ts'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export function stockholmDate(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at)
  const get = (type: string) => parts.find((p) => p.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value
}

export function nextDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
}

/** UTC-tidpunkten då den svenska kalenderdagen börjar. */
export function startOfStockholmDay(date: string): string {
  return stockholmWallClockToUtcIso(date, '00:00')!
}

/** En nyckel går ut kl. 04:00 dagen efter date_to, så att en föreställning
 * som drar över midnatt hinner klart. null = tills vidare. */
export function isKeyExpired(dateTo: string | null, now: Date): boolean {
  if (!dateTo) return false
  return now.getTime() >= Date.parse(stockholmWallClockToUtcIso(nextDate(dateTo), '04:00')!)
}

/** Sista tid en kod kan lösas in: slutet av date_to men högst 7 dagar,
 * eller 24 timmar för en kod som gäller tills vidare. */
export function computeRedeemUntil(dateTo: string | null, now: Date): Date {
  if (!dateTo) return new Date(now.getTime() + DAY_MS)
  return new Date(Math.min(Date.parse(startOfStockholmDay(nextDate(dateTo))), now.getTime() + 7 * DAY_MS))
}

export function isEventInRange(startsAt: string | null, dateFrom: string, dateTo: string | null): boolean {
  if (!startsAt) return false
  const date = stockholmDate(new Date(startsAt))
  return date >= dateFrom && (dateTo === null || date <= dateTo)
}

/** "Samma dag": eventets datum är dagens datum, eller datumet för fyra
 * timmar sedan. Demoarrangörer är undantagna. */
export function isCheckinOpen(startsAt: string | null, isDemo: boolean, now: Date): boolean {
  if (!startsAt) return false
  if (isDemo) return true
  const date = stockholmDate(new Date(startsAt))
  return date === stockholmDate(now) || date === stockholmDate(new Date(now.getTime() - 4 * HOUR_MS))
}

/** "Föreställningen är lör 5 dec kl 13:00. Incheckningen öppnar samma dag."
 * För en föreställning som redan varit stämmer inte "öppnar", så då sägs
 * att incheckningen är stängd. */
export function notTodayMessage(startsAt: string, now: Date): string {
  const at = new Date(startsAt)
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const get = (type: string) => (parts.find((p) => p.type === type)?.value ?? '').replace(/\.$/, '')
  const when = `${get('weekday')} ${get('day')} ${get('month')} kl ${get('hour')}:${get('minute')}`
  return at.getTime() > now.getTime()
    ? `Föreställningen är ${when}. Incheckningen öppnar samma dag.`
    : `Föreställningen var ${when}. Incheckningen är stängd.`
}
