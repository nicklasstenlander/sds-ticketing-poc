#!/usr/bin/env node
// Spärren i public-apply-organizer: ett påhittat x-forwarded-for får inte ge
// nya försök. Kör den riktiga handlern med databasen utbytt mot minnet.
//
// Kör: node scripts/check-apply-organizer-rate-limit.test.mjs  (Node 22.18+)
import { registerHooks } from 'node:module'

let failures = 0
function eq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ` - fick ${JSON.stringify(actual)}, väntade ${JSON.stringify(expected)}`}`)
  if (!ok) failures++
}

const tables = { form_submission_attempts: [], organizer_applications: [] }
globalThis.fakeSupabase = {
  from: (table) => ({
    insert: async (row) => {
      tables[table].push({ created_at: new Date().toISOString(), ...row })
      return { error: null }
    },
    select: () => {
      let rows = tables[table]
      const query = {
        eq: (col, value) => ((rows = rows.filter((r) => r[col] === value)), query),
        gte: (col, value) => ((rows = rows.filter((r) => r[col] >= value)), query),
        then: (resolve) => resolve({ count: rows.length, error: null }),
      }
      return query
    },
  }),
}
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/_shared/supabaseAdmin.ts')
      ? { format: 'module', shortCircuit: true, source: 'export const createAdminClient = () => globalThis.fakeSupabase' }
      : next(url, context),
})

let handler
globalThis.Deno = { env: { get: () => undefined }, serve: (fn) => { handler = fn } }

// Allt som loggas samlas in: adresser får aldrig hamna där.
const logged = []
for (const level of ['info', 'warn', 'error', 'debug']) console[level] = (...args) => logged.push(args.map(String).join(' '))
const realLog = console.log
await import('../supabase/functions/public-apply-organizer/index.ts')

async function apply(headers) {
  console.log = (...args) => logged.push(args.map(String).join(' '))
  try {
    const res = await handler(new Request('https://test.invalid/public-apply-organizer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ organizer_name: 'Testscenen', email: 'test@example.com' }),
    }))
    return res.status
  } finally {
    console.log = realLog
  }
}
async function applyTimes(n, headersFor) {
  const statuses = []
  for (let i = 1; i <= n; i++) statuses.push(await apply(headersFor(i)))
  return statuses
}

eq(
  await applyTimes(5, (i) => ({ 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-for': `203.0.113.${i}, 192.0.2.1`, 'x-real-ip': `203.0.113.${i}` })),
  [200, 200, 200, 429, 429],
  'Nytt påhittat x-forwarded-for varje gång: nekas ändå från 4:e försöket',
)
eq(tables.organizer_applications.length, 3, 'Nekade försök skapar ingen ansökan')
eq(await apply({ 'cf-connecting-ip': '192.0.2.2', 'x-forwarded-for': '192.0.2.1' }), 200, 'En annan adress påverkas inte')
eq(
  await applyTimes(4, (i) => ({ 'x-forwarded-for': `203.0.113.${100 + i}` })),
  [200, 200, 200, 429],
  'Utan cf-connecting-ip: gemensam spärr, x-forwarded-for används inte som reserv',
)
eq(logged.filter((line) => /192\.0\.2\.|203\.0\.113\./.test(line)), [], 'Inga IP-adresser i loggen')

console.log(failures ? `\n${failures} fel` : '\nAlla kontroller gick igenom')
process.exit(failures ? 1 : 0)
