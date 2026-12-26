// Kontrollerar att en publicerad kopia av webben beter sig som den ska:
// sidor, omdirigeringar, inbäddning, typsnitt och appens länkfil.
//
//   node scripts/check-hosting.mjs https://rideau-web.<konto>.workers.dev
//   node scripts/check-hosting.mjs https://rideau.nu --domain
//
// --domain provar även http och www, som bara finns på den riktiga domänen.
// Läser bara. Körs före och efter bytet till Cloudflare, se docs/cloudflare.md.
import { readFile } from 'node:fs/promises'

const base = process.argv[2]?.replace(/\/$/, '')
if (!base) {
  console.error('Ange en adress, t.ex. https://rideau.nu')
  process.exit(2)
}
const withDomain = process.argv.includes('--domain')

let failed = 0
async function check(name, run) {
  try {
    const problem = await run()
    if (problem) throw new Error(problem)
    console.log(`OK   ${name}`)
  } catch (error) {
    failed++
    console.log(`FEL  ${name}: ${error.message}`)
  }
}

const get = (url) => fetch(url, { redirect: 'manual' })
const local = (path) => readFile(new URL(`../public${path}`, import.meta.url))

async function page(path, text) {
  const res = await get(base + path)
  if (res.status !== 200) return `status ${res.status}`
  if (!res.headers.get('content-type')?.startsWith('text/html')) return 'inte text/html'
  if (!(await res.text()).includes(text)) return `saknar "${text}"`
}

async function redirect(from, to) {
  const res = await get(from)
  if (![301, 302, 307, 308].includes(res.status)) return `status ${res.status}`
  const target = new URL(res.headers.get('location'), from).href
  if (target !== to) return `leder till ${target}`
}

async function file(path, typePattern) {
  const res = await get(base + path)
  if (res.status !== 200) return `status ${res.status}`
  const type = res.headers.get('content-type') ?? ''
  if (!typePattern.test(type)) return `content-type ${type}`
  if (res.headers.get('access-control-allow-origin') !== '*') return 'saknar CORS'
  if (!Buffer.from(await res.arrayBuffer()).equals(await local(path))) return 'skiljer sig från public/'
}

await check('startsidan', () => page('/', '<div id="root">'))
await check('startsidans skript och stilmall', async () => {
  const html = await (await get(`${base}/`)).text()
  const paths = [...html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g)].map((m) => m[1])
  if (paths.length < 2) return 'hittar inte filerna i index.html'
  for (const path of paths) {
    const res = await get(new URL(path, `${base}/`))
    if (res.status !== 200) return `${path} ger ${res.status}`
  }
})

for (const path of ['/app/skanner', '/app/biljett', '/kop-avbrutet']) {
  await check(`${path}/`, () => page(`${path}/`, 'Rideau'))
  await check(`${path} utan snedstreck`, () => redirect(`${base}${path}?x=1`, `${base}${path}/?x=1`))
}

await check('appens länkfil', () =>
  file('/.well-known/apple-app-site-association', /^application\/(json|octet-stream)/))
await check('embed.js', () => file('/embed.js', /javascript/))
for (const weight of [400, 700, 800]) {
  await check(`typsnitt ${weight}`, () => file(`/fonts/manrope-${weight}.woff2`, /font\/woff2/))
}
await check('får visas i iframe (skyltskärmar)', async () => {
  const { headers } = await get(`${base}/`)
  if (headers.has('x-frame-options')) return 'X-Frame-Options är satt'
  if (headers.get('content-security-policy')?.includes('frame-ancestors')) return 'frame-ancestors är satt'
})
await check('saknad fil ger 404', async () => {
  const { status } = await get(`${base}/assets/finns-inte.js`)
  if (status !== 404) return `status ${status}`
})

if (withDomain) {
  const { host } = new URL(base)
  await check('http skickas till https', () => redirect(`http://${host}/`, `https://${host}/`))
  await check('www skickas vidare med sökvägen kvar', () =>
    redirect(`https://www.${host}/app/skanner/?x=1`, `https://${host}/app/skanner/?x=1`))
}

console.log(failed ? `\n${failed} fel` : '\nAllt stämmer')
process.exit(failed ? 1 : 0)
