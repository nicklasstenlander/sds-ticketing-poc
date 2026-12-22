// Koder och nycklar för skanneranslutningen (Rideau 2.0, fas 1).
//
// Kod:    8 tecken Crockford-base32 (40 slumpbitar), visas som ABCD-EFGH.
// Nyckel: "rsk_" + 256 slumpbitar i hex. Prefixet gör att en uppenbart
//         främmande token kan nekas utan ett databasanrop.
//
// Bara hashar lagras. Nyckeln har 256 bitar, så SHA-256 räcker. Koden har
// bara 40 bitar och en IPv4-adress bara 32 - en vanlig hash av dem går att
// räkna baklänges, så de hashas med en serverhemlighet (HMAC).
import { base32Encode } from './base32.ts'

const DEVICE_TOKEN_PATTERN = /^rsk_[0-9a-f]{64}$/

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function generateInviteCode(): string {
  return base32Encode(crypto.getRandomValues(new Uint8Array(5))) // 40 bitar = exakt 8 tecken
}

/** "ABCDEFGH" -> "ABCD-EFGH" */
export function formatInviteCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/** Tål hur en människa skriver av koden: bindestreck, mellanslag och
 * gemener ignoreras, O läses som 0 och I/L som 1. */
export function normalizeInviteCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-\u2010-\u2015]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
}

export function generateDeviceToken(): string {
  return `rsk_${toHex(crypto.getRandomValues(new Uint8Array(32)))}`
}

export function isDeviceToken(token: string): boolean {
  return DEVICE_TOKEN_PATTERN.test(token)
}

export async function hashDeviceToken(token: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))))
}

async function keyedHash(secret: string, purpose: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${purpose}:${value}`))))
}

/** Hemligheten är service role-nyckeln, som varje funktion redan har. Byts
 * den slutar ej inlösta koder att gälla (skapa en ny); telefoner som redan
 * är anslutna påverkas inte. */
export function hashInviteCode(secret: string, normalizedCode: string): Promise<string> {
  return keyedHash(secret, 'scanner-invite-code', normalizedCode)
}

export function hashClientIp(secret: string, ip: string): Promise<string> {
  return keyedHash(secret, 'scanner-connect-ip', ipBucket(ip))
}

/** En IPv6-kund förfogar normalt över ett helt /64, så spärren gäller
 * nätet och inte den enskilda adressen. IPv4 används som den är. */
export function ipBucket(ip: string): string {
  const value = ip.trim().toLowerCase()
  if (!value.includes(':') || value.includes('.')) return value
  const [head, tail = ''] = value.split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = tail ? tail.split(':') : []
  const missing = value.includes('::') ? Math.max(0, 8 - headGroups.length - tailGroups.length) : 0
  const groups = [...headGroups, ...Array(missing).fill('0'), ...tailGroups]
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/** Klientens adress från cf-connecting-ip. Cloudflare (framför Supabase)
 * skriver alltid över den, så klienten kan inte välja den själv. Använd
 * INTE x-forwarded-for här: dess första värde kommer från klienten. */
export function clientIp(req: Request): string | null {
  return req.headers.get('cf-connecting-ip')?.trim() || null
}
