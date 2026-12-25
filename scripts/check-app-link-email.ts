// "Visa i Rideau-appen" i biljettmejlet (Rideau 2.0, fas 2, 2.4). Kör den
// riktiga sendConfirmationEmail med ett påhittat Resend: avstängd ska
// mejlet inte ha någon knapp, påslagen ska exakt knappen skilja.
//
// Kör: deno run -A --no-lock scripts/check-app-link-email.ts
import { sendConfirmationEmail } from '../supabase/functions/_shared/sendConfirmationEmail.ts'

let failures = 0
function assertTrue(ok: boolean, label: string) {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}`)
  if (!ok) failures++
}

Deno.env.set('RESEND_API_KEY', 'pahittad')
Deno.env.set('RESEND_FROM', 'Biljetter <biljetter@example.se>')
Deno.env.set('FRONTEND_BASE_URL', 'https://biljetter.example.se/')
const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

async function html(flag: string | null): Promise<string> {
  if (flag === null) Deno.env.delete('APP_LINKS_ENABLED')
  else Deno.env.set('APP_LINKS_ENABLED', flag)
  let sent = ''
  const original = globalThis.fetch
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body)).html
    return Promise.resolve(new Response('{"id":"x"}', { status: 200, headers: { 'content-type': 'application/json' } }))
  }) as typeof fetch
  try {
    await sendConfirmationEmail({
      buyerName: 'Test', buyerEmail: 'test@example.com', eventTitle: 'Test', eventVenue: null, eventStartsAt: '2027-01-16T13:00:00Z',
      orderId, paidAt: '2027-01-02T13:00:00Z', tickets: [{ ticket_code: 'TEST0000000000000000000001', qrUrl: 'https://example.se/x.png', typeName: 'Vuxen' }],
      termsUrl: null, replyTo: null, receipt: { sellerLegalName: null, sellerOrgNumber: null, totalOre: 15000, paymentMethod: null, lines: [] },
    } as Parameters<typeof sendConfirmationEmail>[0])
  } finally {
    globalThis.fetch = original
  }
  return sent
}

const off = await html(null)
assertTrue(off.includes(orderId) && !off.includes('Rideau-appen') && !off.includes('/app/'), 'utan inställningen: ingen knapp')
for (const value of ['', 'false', '1', 'TRUE']) assertTrue((await html(value)) === off, `APP_LINKS_ENABLED="${value}" är avstängd`)
const on = await html('true')
const button = /\n {6}<p style="text-align:center;margin:24px 0;">[\s\S]*?<\/p>/.exec(on)?.[0] ?? ''
assertTrue(button.includes(`href="https://biljetter.example.se/app/biljett/#order=${orderId}"`), 'påslagen: knappen leder till /app/biljett/#order=<id>')
assertTrue(on.replace(button, '') === off, 'påslagen: allt annat i mejlet är likadant')

if (failures) Deno.exit(1)
console.log('Alla kontroller godkända.')
