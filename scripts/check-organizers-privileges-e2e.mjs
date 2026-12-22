#!/usr/bin/env node
// Läs- och skrivrätten till organizers (*_organizers_column_privileges.sql). Kör de
// riktiga funktionerna och webben mot en lokal databas och jämför FÖRE
// (hela tabellen läsbar, som Supabases standard) med EFTER migrationen:
// de interna kolumnerna ska gå att läsa före men inte efter, och varje
// sida ska visa exakt samma sak. Skrivning ska nekas, men admin ska kunna
// byta arrangörens namn. Rör aldrig produktionen.
//
// Kräver samma som scripts/edge-harness.mjs:
//   npm i --no-save pg@8 deno@2 && node scripts/check-organizers-privileges-e2e.mjs
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { repo, sleep, startHarness } from './edge-harness.mjs'

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}
const PUBLIC = ['id', 'is_demo', 'name', 'slug', 'terms_url']
const dir = join(repo, 'supabase/migrations')
const migration = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('_organizers_column_privileges.sql'))), 'utf8')

const WEB_PORT = 57990
const h = await startHarness({
  name: 'org-e2e',
  portBase: 57432,
  functions: ['admin-list-organizers', 'admin-events', 'admin-event-tickets', 'admin-recent-orders', 'admin-list-members', 'admin-ticket-types', 'admin-discount-codes',
    'admin-scanner-access', 'admin-waitlist', 'admin-list-applications', 'admin-list-stuck-emails', 'admin-connect-stripe', 'admin-update-organizer', 'public-fee-config'],
  env: { STRIPE_SECRET_KEY: 'sk_test_pahittad', RESEND_API_KEY: '' },
})
const { q, jwt, users } = h
let vite, browser
try {
  // === Testdata ===
  const org = async (slug, extra) => (await q(`insert into organizers(name,slug,contact_email,stripe_account_id,stripe_onboarding_complete,legal_name,org_number,terms_url,is_demo)
    values ($1,$2,$3,'acct_hemlig',true,'Hemligt AB','556000-0000',$4,$5) returning id`, [`Org ${slug}`, slug, `hemlig-${slug}@example.com`, extra.terms ?? null, extra.demo ?? false]))[0].id
  await q(`delete from organizers where slug in ('org-a','org-demo')`)
  const A = await org('org-a', { terms: 'https://example.se/villkor' }), DEMO = await org('org-demo', { demo: true })
  const at = (days) => new Date(Date.now() + days * 86400000).toISOString()
  const mk = async (o, slug, days) => {
    const id = (await q(`insert into events(slug,title,venue,starts_at,status,capacity,organizer_id,poster_landscape_url) values ($1,$1,'Aulan',$2,'published',100,$3,'data:image/gif;base64,R0lGODlhAQABAAAAACw=') returning id`, [slug, at(days), o]))[0].id
    await q(`insert into ticket_types(event_id,name,price_ore,vat_rate) values ($1,'Vuxen',15000,6)`, [id])
    return id
  }
  const event = await mk(A, 'visning', 10)
  await mk(DEMO, 'demovisning', 11)
  const exp = Math.floor(Date.now() / 1000) + 3600
  const login = (id) => { const t = jwt({ role: 'authenticated', sub: id, aud: 'authenticated', exp }); users.set(t, id); return t }
  const memberId = randomUUID(), platformId = randomUUID()
  await q(`insert into auth.users(id,email) values ($1,'a@example.com'),($2,'p@example.com')`, [memberId, platformId])
  await q(`insert into organizer_members(organizer_id,user_id) values ($1,$2)`, [A, memberId])
  await q(`insert into platform_admins(user_id) values ($1)`, [platformId])
  const roles = { anon: jwt({ role: 'anon' }), inloggad: login(memberId) }
  const service = jwt({ role: 'service_role' })
  const columns = (await q(`select column_name c from information_schema.columns where table_schema='public' and table_name='organizers' order by 1`)).map((r) => r.c)

  // === API:et: vilka kolumner går att läsa? ===
  const rest = async (path, token) => {
    const r = await fetch(`${h.restUrl}/${path}`, { headers: { authorization: `Bearer ${token}` } })
    return { status: r.status, body: await r.json() }
  }
  async function readable(token) {
    const result = []
    for (const c of columns) if ((await rest(`organizers?select=${c}`, token)).status === 200) result.push(c)
    return result
  }

  // === Skrivning: rättigheten i databasen, och försök genom API:et ===
  const WRITES = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
  const dbRole = { anon: 'anon', inloggad: 'authenticated' }
  const held = async (role) => {
    const result = []
    for (const p of WRITES) if ((await q(`select has_table_privilege($1, 'public.organizers', $2) x`, [role, p]))[0].x) result.push(p)
    return result
  }
  const write = async (method, path, token, body) => {
    const r = await fetch(`${h.restUrl}/${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    const t = await r.text()
    return { status: r.status, body: t ? JSON.parse(t) : null }
  }
  const snapshot = async () => JSON.stringify(await q(`select * from organizers order by id`))

  // === Webben ===
  vite = spawn(join(repo, 'node_modules/.bin/vite'), ['--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repo, env: { ...process.env, VITE_SUPABASE_URL: h.url, VITE_SUPABASE_ANON_KEY: roles.anon, VITE_SENTRY_DSN: '' }, stdio: 'ignore' })
  const web = `http://127.0.0.1:${WEB_PORT}`
  for (let i = 0; i < 60; i++) { if (await fetch(web).then((r) => r.ok, () => false)) break; await sleep(250) }
  browser = await chromium.launch()
  const publicPages = { '/evenemang': 'visning', '/kop/visning': 'Vuxen', '/villkor/sds': 'Köpvillkor', '/skylt?o=l&e=alla&i=1': 'visning' }
  const adminPages = { '/admin': 'visning', [`/admin/event/${event}`]: 'visning', '/admin/dashboard': '', '/admin/organizers': 'org-a', '/admin/stripe-installning': '', '/admin/embed': '', '/admin/skanner': '', '/admin/affischer': 'visning' }
  const visitors = {
    besökare: { pages: publicPages },
    arrangör: { pages: { ...publicPages, ...adminPages }, token: roles.inloggad, id: memberId },
    plattformsadmin: { pages: adminPages, token: login(platformId), id: platformId, workspace: A },
  }
  async function visitAll() {
    const seen = {}
    await Promise.all(Object.entries(visitors).map(async ([who, v]) => {
      const context = await browser.newContext()
      await context.route((u) => u.hostname !== '127.0.0.1', (route) => route.abort())
      if (v.token) {
        await context.addInitScript(([session, workspace]) => {
          localStorage.setItem('sb-127-auth-token', session)
          if (workspace) localStorage.setItem('scenpass_active_organizer_id', workspace)
        }, [JSON.stringify({ access_token: v.token, refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: v.id, aud: 'authenticated', email: 'test@example.com' } }), v.workspace])
      }
      for (const [path, expected] of Object.entries(v.pages)) {
        const page = await context.newPage()
        const errors = []
        page.on('pageerror', (e) => errors.push(e.message))
        page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith(h.url)) errors.push(`${r.status()} ${new URL(r.url()).pathname}`) })
        await page.goto(`${web}/#${path}`)
        await page.waitForLoadState('networkidle')
        // Fältens värden räknas med (arrangörens namn). Klockslaget för
        // senaste hämtningen skiljer alltid mellan två besök.
        const fields = await page.locator('input, textarea').evaluateAll((all) => all.map((f) => f.value).join(' '))
        const text = `${await page.locator('body').innerText()} ${fields}`.replace(/\s+/g, ' ').replace(/senast hämtad [\d:]+/, 'senast hämtad')
        seen[`${who} ${path.replace(event, ':id')}`] = { text, errors, expected }
        await page.close()
      }
      await context.close()
    }))
    return seen
  }

  // === FÖRE: standardrättigheten, som i produktion ===
  await q(`grant all on table organizers to anon, authenticated`)
  for (const [who, role] of Object.entries(dbRole)) ok((await held(role)).length === WRITES.length, `före: ${who} har skrivrätt på tabellen (bristen finns)`, await held(role))
  for (const [who, token] of Object.entries(roles)) {
    const r = await readable(token)
    ok(r.includes('contact_email') && r.includes('stripe_account_id') && r.length === columns.length, `före: ${who} kan läsa alla ${columns.length} kolumner (bristen finns, och testet ser den)`, r)
  }
  const before = await visitAll()

  // === EFTER ===
  await q(migration)
  for (const [who, token] of Object.entries(roles)) {
    const r = await readable(token)
    ok(JSON.stringify(r) === JSON.stringify(PUBLIC), `efter: ${who} läser bara ${PUBLIC.join(', ')}`, r)
    for (const [label, path] of [['select=*', 'organizers'], ['inbäddad i events', 'events?select=slug,organizers(contact_email)'], ['inbäddad *', 'events?select=slug,organizers(*)'],
      ['som filter', 'organizers?select=name&contact_email=like.hemlig*'], ['som sortering', 'organizers?select=name&order=stripe_account_id'], ['som filter via events', 'events?select=slug,organizers!inner(name)&organizers.stripe_account_id=eq.acct_hemlig']]) {
      const x = await rest(path, token)
      ok(x.status >= 400 && x.body.code === '42501', `efter: ${who} nekas interna kolumner, ${label}`, x)
    }
  }
  const rowsBefore = await snapshot()
  for (const [who, token] of Object.entries(roles)) {
    ok((await held(dbRole[who])).length === 0, `efter: ${who} har ingen skrivrätt kvar`, await held(dbRole[who]))
    for (const [method, path, body] of [['POST', 'organizers', { name: 'Intrång', slug: 'intrang' }], ['PATCH', `organizers?id=eq.${A}`, { name: 'Intrång' }], ['DELETE', `organizers?id=eq.${A}`]]) {
      const x = await write(method, path, token, body)
      ok(x.status >= 400 && x.body?.code === '42501' && x.body.message === 'permission denied for table organizers', `efter: ${who} nekas ${method}`, x)
    }
    const client = await h.pool.connect()
    try {
      await client.query('begin')
      await client.query(`set local role ${dbRole[who]}`)
      const code = await client.query('truncate organizers cascade').then(() => 'gick', (e) => e.code)
      ok(code === '42501', `efter: ${who} nekas TRUNCATE`, code)
    } finally {
      await client.query('rollback')
      client.release()
    }
  }
  ok(await snapshot() === rowsBefore, 'efter: inget försök har ändrat någon rad')
  const s = await rest('organizers?select=*&slug=eq.org-a', service)
  ok(s.status === 200 && s.body[0].contact_email === 'hemlig-org-a@example.com', 'efter: servern (service_role) läser allt')
  const after = await visitAll()
  for (const [key, a] of Object.entries(after)) {
    const b = before[key]
    // Admin frågar alltid efter plattformslistan; en vanlig arrangör får 403.
    const errors = (page) => page.errors.filter((e) => !(key.startsWith('arrangör') && e === '403 /functions/v1/admin-list-organizers'))
    const at = [...a.text].findIndex((ch, i) => ch !== b.text[i])
    ok(a.text === b.text && a.text.includes(a.expected) && errors(a).length === 0 && errors(b).length === 0 && !a.text.includes('Failed to fetch'), `sidan är likadan och utan fel: ${key} (${a.text.length} tecken)`,
      { före: b.text.slice(Math.max(0, at - 60), at + 60), efter: a.text.slice(Math.max(0, at - 60), at + 60), fel: errors(a), felFöre: errors(b) })
  }
  // === Admin byter namn, som arrangör och som plattformsadmin ===
  for (const [who, name] of [['arrangör', 'Nytt namn A'], ['plattformsadmin', 'Nytt namn B']]) {
    const v = visitors[who]
    const r = await fetch(`${h.url}/functions/v1/admin-update-organizer`, { method: 'POST', headers: { authorization: `Bearer ${v.token}`, 'content-type': 'application/json', ...(v.workspace && { 'x-organizer-id': v.workspace }) }, body: JSON.stringify({ name }) })
    const saved = (await q(`select name from organizers where id=$1`, [A]))[0].name
    const shown = (await rest('events?select=organizers(name)&slug=eq.visning', roles.anon)).body[0]?.organizers?.name
    ok(r.status === 200 && saved === name && shown === name, `efter: ${who} kan ändra arrangörens namn, och webben får det nya`, { status: r.status, saved, shown })
  }
  ok(!after['besökare /evenemang'].text.includes('demovisning') && !after['besökare /skylt?o=l&e=alla&i=1'].text.includes('demovisning'), 'demoeventet är fortfarande dolt')
  ok(after['besökare /kop/visning'].text.includes('Org org-a') && /villkor/i.test(after['besökare /kop/visning'].text), 'köpsidan visar arrangör och köpvillkor')
} catch (e) {
  console.error('AVBRÖTS:', e)
  console.error(h.logs().slice(-2000))
  failures++
} finally {
  await browser?.close()
  vite?.kill('SIGKILL')
  h.cleanup()
}
console.log(failures ? `\n${failures} FEL` : '\nAlla kontroller godkända.')
process.exit(failures ? 1 : 0)
