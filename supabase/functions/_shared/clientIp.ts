/** Klientens adress från cf-connecting-ip. Cloudflare (framför Supabase)
 * sätter den och nekar anrop där klienten själv skickar med den (403, error
 * 1000 - kontrollerat mot produktion 2026-12-22). Använd INTE
 * x-forwarded-for: dess första värde kommer från klienten. */
export function clientIp(req: Request): string | null {
  return req.headers.get('cf-connecting-ip')?.trim() || null
}
