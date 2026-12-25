// Svarsadressen i mejl till köpare och väntelista (_shared/replyTo.ts):
// arrangörens contact_email, annars SUPPORT_REPLY_TO_EMAIL, annars ingen.
// Kör de riktiga mejlfunktionerna med ett påhittat Resend och en påhittad
// databas. Ett fel i svarsadressen får aldrig stoppa ett mejl.
//
// Kör: deno run -A --no-lock scripts/check-reply-to.ts
import { attemptConfirmationEmail } from '../supabase/functions/_shared/attemptConfirmationEmail.ts'
import { attemptRefundEmail } from '../supabase/functions/_shared/refundEmail.ts'
import { cleanEmailAddress, resolveReplyTo } from '../supabase/functions/_shared/replyTo.ts'
import { sendWaitlistOffer } from '../supabase/functions/_shared/waitlistEmail.ts'

let failures = 0
function assertEqual(actual: unknown, expected: unknown, label: string) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.info(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : `\n     fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`}`)
  if (!ok) failures++
}

const ORGANIZER = 'info@arrangor.example'
const SUPPORT = 'support@rideau.example'
Deno.env.set('RESEND_API_KEY', 'pahittad')
Deno.env.set('RESEND_FROM', 'Rideau <biljetter@rideau.example>')
Deno.env.delete('STRIPE_SECRET_KEY')
function setSupport(value: string | null) {
  if (value === null) Deno.env.delete('SUPPORT_REPLY_TO_EMAIL')
  else Deno.env.set('SUPPORT_REPLY_TO_EMAIL', value)
}

// === 1. Vilken adress som väljs ===
for (const [input, expected] of [
  ['a@b.se', 'a@b.se'], ['  a.b+c@d-e.co.uk ', 'a.b+c@d-e.co.uk'], ['Rideau <info@rideau.nu>', 'info@rideau.nu'],
  [null, null], [undefined, null], ['', null], ['   ', null], ['saknar-at', null], ['a@b', null], ['a@b.se, c@d.se', null], ['a@b.se;c@d.se', null],
  ['a@b.se\r\nBcc: c@d.se', null], ['å@b.se', null], ['a@bö.se', null], ['a..b@c.se', null], ['a b@c.se', null], ['Namn <trasig>', null], [`${'a'.repeat(250)}@b.se`, null],
] as [string | null | undefined, string | null][]) {
  assertEqual(cleanEmailAddress(input), expected, `adressen ${JSON.stringify(input)?.slice(0, 40)}`)
}
setSupport(`Rideau <${SUPPORT}>`)
assertEqual(resolveReplyTo(ORGANIZER), ORGANIZER, 'arrangörens adress går före')
assertEqual(resolveReplyTo(null), SUPPORT, 'arrangören saknar adress: supportadressen, utan namn')
assertEqual(resolveReplyTo('trasig'), SUPPORT, 'arrangörens adress är ogiltig: supportadressen')
setSupport('trasig')
assertEqual(resolveReplyTo(null), null, 'båda oanvändbara: ingen')
setSupport(null)
assertEqual(resolveReplyTo(null), null, 'båda saknas: ingen')

// === 2. Mejlen ===
type Body = { from: string; to: string; reply_to?: string; attachments?: { content: string }[] }
let sent: Body[] = []
let keys: (string | undefined)[] = []
let respond: (body: Body) => number = () => 200
globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as Body
  sent.push(body)
  keys.push((init?.headers as Record<string, string>)['Idempotency-Key'])
  return Promise.resolve(new Response('{"id":"x"}', { status: respond(body) }))
}) as typeof fetch
for (const method of ['log', 'warn', 'error'] as const) console[method] = () => {}

/** Påhittad databas: claimen lyckas, ordern har arrangörens adress. */
type Contact = string | null | 'dbfel' | 'kastar'
function fakeSupabase(contact: Contact) {
  let selected = ''
  const chain = {
    select: (columns: string) => { selected = columns; return chain },
    update: () => ({ eq: () => Promise.resolve({ error: null }) }),
    eq: () => chain,
    abortSignal: () => chain,
    maybeSingle: () => {
      if (contact === 'kastar') throw new Error('nätverket')
      if (contact === 'dbfel') return Promise.resolve({ data: null, error: { message: 'nere', code: 'X' } })
      if (!selected.includes('contact_email')) throw new Error('contact_email läses inte')
      return Promise.resolve({
        data: {
          buyer_name: 'Test', buyer_email: 'kopare@example.com', total_ore: 100, archived_reason: null,
          events: { title: 'Test', starts_at: '2027-01-16T13:00:00Z', organizers: { name: 'Org', contact_email: contact } },
        },
        error: null,
      })
    },
  }
  return { from: () => chain, rpc: () => ({ single: () => Promise.resolve({ data: { claimed: true }, error: null }) }) } as never
}

const confirmation = async (contact: Contact) => {
  sent = []
  return (await attemptConfirmationEmail({
    supabase: fakeSupabase(contact), orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paymentIntentId: null, paidAt: '2027-01-02T13:00:00Z',
    buyerName: 'Test', buyerEmail: 'kopare@example.com', totalOre: 100, eventTitle: 'Test', eventVenue: null, eventStartsAt: '2027-01-16T13:00:00Z',
    organizerLegalName: null, organizerOrgNumber: null, organizerTermsUrl: null, orderItems: [],
    ticketsWithQr: [{ ticket_code: 'TEST0000000000000000000001', qrUrl: 'https://example.se/x.png', typeName: 'Vuxen' }], force: false,
  })).sent
}
const refund = async (contact: Contact) => {
  sent = []
  return (await attemptRefundEmail({ supabase: fakeSupabase(contact), orderId: 'order-1', fullRefund: true, cancelled: true, refundedOre: 100 })).sent
}
const waitlist = async (contact: Contact) => {
  sent = []
  await sendWaitlistOffer('kopare@example.com', { name: 'Test', eventTitle: 'Test', eventVenue: null, eventStartsAt: null, purchaseUrl: 'https://example.se', organizerName: null }, resolveReplyTo(contact))
  return true
}

/** Texten i PDF:en: packa upp strömmarna och läs de hexkodade raderna. */
async function pdfText(body: Body): Promise<string> {
  const raw = atob(body.attachments![0].content)
  let text = ''
  for (const match of raw.matchAll(/[^d]stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      const packed = Uint8Array.from(match[1], (c) => c.charCodeAt(0))
      const content = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate'))).text()
      for (const hex of content.matchAll(/<([0-9A-F]+)> Tj/g)) text += hex[1].replace(/../g, (h) => String.fromCharCode(parseInt(h, 16))) + '\n'
    } catch { /* bild eller typsnitt */ }
  }
  return text
}

for (const [name, send] of [['biljettmejl', confirmation], ['återbetalning', refund], ['väntelista', waitlist]] as const) {
  respond = () => 200
  setSupport(SUPPORT)
  assertEqual([await send(ORGANIZER), sent.length, sent[0]?.reply_to], [true, 1, ORGANIZER], `${name}: svar går till arrangören`)
  assertEqual(sent[0]?.from, 'Rideau <biljetter@rideau.example>', `${name}: avsändaren är RESEND_FROM`)
  assertEqual([await send(null), sent[0]?.reply_to], [true, SUPPORT], `${name}: annars till supportadressen`)
  assertEqual([await send('trasig, adress'), sent[0]?.reply_to], [true, SUPPORT], `${name}: ogiltig arrangörsadress ger supportadressen`)
  setSupport(null)
  assertEqual([await send(null), sent.length, 'reply_to' in sent[0]], [true, 1, false], `${name}: skickas utan reply_to när båda saknas`)
  respond = (body) => (body.reply_to ? 422 : 200)
  assertEqual([await send(ORGANIZER), sent.map((b) => b.reply_to ?? null)], [true, [ORGANIZER, null]], `${name}: avvisar Resend svarsadressen skickas mejlet utan den`)
  respond = () => 500
  assertEqual([await send(ORGANIZER).catch(() => false), sent.length], [false, 1], `${name}: andra Resend-fel ger inget extra försök`)
}

respond = (body) => (body.reply_to ? 422 : 200)
keys = []
await refund(ORGANIZER)
assertEqual(keys, ['refund-email/order-1', 'refund-email/order-1/utan-svarsadress'], 'återbetalning: försöket utan svarsadress har en egen nyckel')

respond = () => 200
setSupport(SUPPORT)
for (const broken of ['dbfel', 'kastar'] as const) {
  assertEqual([await confirmation(broken), sent[0]?.reply_to], [true, SUPPORT], `biljettmejl: skickas även om adressen inte går att läsa (${broken})`)
}

// === 3. PDF:en visar samma adress ===
await confirmation(ORGANIZER)
assertEqual((await pdfText(sent[0])).includes(`Svara på mailet eller skriv till ${ORGANIZER}.`), true, 'PDF: arrangörens adress')
await confirmation(null)
assertEqual((await pdfText(sent[0])).includes(`skriv till ${SUPPORT}.`), true, 'PDF: supportadressen')
setSupport(null)
await confirmation(null)
const without = await pdfText(sent[0])
assertEqual([without.includes('Svara på mailet.'), without.includes('@')], [true, false], 'PDF: ingen adress när mejlet saknar reply_to')

console.info(failures === 0 ? '\nAlla kontroller godkända.' : `\n${failures} kontroll(er) misslyckades.`)
if (failures) Deno.exit(1)
