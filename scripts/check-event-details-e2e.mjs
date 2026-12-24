#!/usr/bin/env node
// Kategori, ort och "Passar barn" (Rideau 2.0, fas 3B), ordern 3B.4: kör de
// riktiga funktionerna och adminformuläret mot en lokal databas, före och
// efter migrationen. Rör aldrig produktionen.
//
// Kräver samma som scripts/edge-harness.mjs:
//   npm i --no-save pg@8 deno@2 && node scripts/check-event-details-e2e.mjs
// BASELINE = koden att jämföra med (standard f43407c, main före fas 3B).
// OUT_DIR = mapp för skärmbilder av formuläret (tas bara om den är satt).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { validateEventDetail, validateEventList } from './app-contract.mjs'
import { repo, sleep, startHarness } from './edge-harness.mjs'
import { EVENT_CATEGORIES } from '../supabase/functions/_shared/eventCategories.ts'

let failures = 0
const ok = (cond, label, extra) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` - fick ${JSON.stringify(extra)}`}`)
  if (!cond) failures++
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const dir = join(repo, 'supabase/migrations')
const sqlFile = (suffix) => readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(suffix))), 'utf8')

const WEB_PORT = 58990
const h = await startHarness({
  name: 'details-e2e',
  portBase: 58432,
  baseline: process.env.BASELINE ?? 'f43407c',
  functions: ['admin-create-event', 'admin-update-event', 'admin-duplicate-event', 'admin-events', 'admin-ticket-types', 'admin-list-organizers', 'admin-discount-codes', 'app-events', 'public-embed', 'public-events'],
  oldFunctions: ['public-embed', 'public-events', 'app-events'],
  env: { STRIPE_SECRET_KEY: 'sk_test_pahittad', RESEND_API_KEY: '' },
})
const { q, call, jwt, users } = h
let vite, browser
try {
  // === Testdata, i databasen som den ser ut före migrationen ===
  await q(`alter table events drop column category, drop column city, drop column family_friendly`)
  await q(sqlFile('_event_description.sql').replace(/^alter table.*$/m, ''))
  await q(`delete from organizers where slug in ('org-a','org-b','org-demo')`)
  const org = async (slug, demo = false) => (await q(`insert into organizers(name,slug,is_demo,stripe_account_id,stripe_onboarding_complete) values ($1,$2,$3,'acct_x',true) returning id`, [`Org ${slug}`, slug, demo]))[0].id
  const A = await org('org-a'), B = await org('org-b'), DEMO = await org('org-demo', true)
  const at = (days) => new Date(Math.floor(Date.now() / 1000) * 1000 + days * 86400000).toISOString()
  const mk = async (o, slug, days, status = 'published') => {
    const id = (await q(`insert into events(slug,title,venue,starts_at,status,capacity,organizer_id) values ($1,$1,'Aulan',$2,$3,100,$4) returning id`, [slug, at(days), status, o]))[0].id
    await q(`insert into ticket_types(event_id,name,price_ore,vat_rate) values ($1,'Vuxen',15000,6)`, [id])
    return id
  }
  const old = await mk(A, 'gammal', 10), draft = await mk(A, 'utkast', 11, 'draft'), other = await mk(B, 'annan', 12)
  const otherDraft = await mk(B, 'annan-utkast', 13, 'draft'), demo = await mk(DEMO, 'demo', 14)
  await mk(A, 'installd', 9, 'cancelled')

  const exp = Math.floor(Date.now() / 1000) + 3600
  const member = async (o) => {
    const id = randomUUID(), token = jwt({ role: 'authenticated', sub: id, aud: 'authenticated', exp })
    await q(`insert into auth.users(id,email) values ($1,$2)`, [id, `${id}@example.com`])
    await q(`insert into organizer_members(organizer_id,user_id) values ($1,$2)`, [o, id])
    users.set(token, id)
    return { id, token }
  }
  const a = await member(A), b = await member(B)
  const post = (name, body, who = a) => call(name, { token: who.token, body })
  const row = async (id) => (await q(`select * from events where id=$1`, [id]))[0]
  const details = async (id) => { const r = await row(id); return [r.category, r.city, r.family_friendly] }

  // Svaren som andra appar läser. server_time skiljer alltid.
  const readers = ['public-events', 'public-embed?organizer=org-a', 'public-embed?organizer=org-b', 'public-embed?events=gammal,annan']
  const publicAnswers = async (prefix) => {
    const result = {}
    for (const r of readers) {
      const x = await call(prefix + r)
      result[r] = [x.status, { ...x.body, server_time: null }]
    }
    return result
  }

  // === 1. Migrationen ===
  const OLD_COLUMNS = `select (to_jsonb(e) - 'category' - 'city' - 'family_friendly')::text x from events e order by id`
  const rowsBefore = await q(OLD_COLUMNS)
  const before = await publicAnswers('old:')
  ok(Object.values(before).every(([status, body]) => status === 200 && body.events.length > 0), '6: jämförelsen har event i alla svar', Object.values(before).map((x) => x[1].events?.length))
  const acl = async () => (await q(`select array(select unnest(proacl)::text order by 1) x from pg_proc where oid='duplicate_event(uuid)'::regprocedure`))[0].x
  // Den gamla filen drar bara in public; den nedlåsta rättigheten är den som gäller i produktion.
  await q(`revoke all on function duplicate_event(uuid) from anon, authenticated`)
  const aclBefore = await acl()
  await q(sqlFile('_event_category_city.sql'))
  await sleep(500) // PostgREST läser in schemat på nytt
  ok(rowsBefore.length === 6 && same(await q(OLD_COLUMNS), rowsBefore), '1: inga befintliga värden ändras')
  ok((await q(`select count(*)::int c from events where category is null and city is null and family_friendly = false`))[0].c === 6, '1: befintliga event får null, null och false')
  ok(same(await acl(), aclBefore) && !/anon|authenticated/.test(aclBefore.join()), '1: duplicate_event behåller sina rättigheter', { före: aclBefore, efter: await acl() })
  const denied = async (sql, value) => (await q(`update events set ${sql} = $1 where id = '${old}'`, [value]).then(() => 'gick', (e) => e.code)) === '23514'
  ok(await denied('category', 'opera') && await denied('category', ''), '1: databasen nekar ogiltig kategori')
  ok(await denied('city', '') && await denied('city', ' Nacka') && await denied('city', 'Nacka ') && await denied('city', 'x'.repeat(61)), '1: databasen nekar tom, för lång och otrimmad ort')
  const inDb = (await q(`select pg_get_constraintdef(oid) d from pg_constraint where conname='events_category_check'`))[0].d
  ok(same([...inDb.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(), EVENT_CATEGORIES.map((c) => c.code).sort()), '1: databasens lista är samma som filens', inDb)

  // === 2. Publicering ===
  let r = await post('admin-update-event', { event_id: draft, status: 'published' })
  ok(r.status === 400 && r.body.code === 'PUBLISH_DETAILS_MISSING' && same(r.body.missing, ['category', 'city']) && r.body.error === 'Fyll i kategori och ort innan eventet publiceras.', '2: publicering utan kategori och ort nekas', r)
  r = await post('admin-update-event', { event_id: draft, status: 'published', category: 'dance' })
  ok(r.status === 400 && same(r.body.missing, ['city']) && same(await details(draft), [null, null, false]), '2: bara orten saknas: nekas, och inget sparas', r)
  await post('admin-update-event', { event_id: draft, city: 'Kista' })
  r = await post('admin-update-event', { event_id: draft, status: 'published' })
  ok(r.status === 400 && same(r.body.missing, ['category']), '2: bara kategorin saknas: nekas', r)
  r = await post('admin-update-event', { event_id: draft, status: 'published', city: '' , category: 'dance' })
  ok(r.status === 400 && same(r.body.missing, ['city']), '2: orten kan inte tömmas i samma anrop', r)
  r = await post('admin-update-event', { event_id: draft, status: 'published', category: 'dance' })
  ok(r.status === 200 && (await row(draft)).status === 'published', '2: med båda går det', r)
  r = await post('admin-update-event', { event_id: old, title: 'Gammal, ny titel', category: null, city: '', family_friendly: false })
  ok(r.status === 200 && same(await details(old), [null, null, false]), '2: ett redan publicerat event utan fälten går att spara', r)
  ok((await post('admin-update-event', { event_id: old, status: 'published' })).status === 200, '2: även när status skickas med oförändrad')
  for (const [body, code] of [[{ category: 'opera' }, 'CATEGORY_INVALID'], [{ city: 'x'.repeat(61) }, 'CITY_INVALID'], [{ family_friendly: 'ja' }, 'FAMILY_FRIENDLY_INVALID']]) {
    const u = await post('admin-update-event', { event_id: old, ...body })
    const c = await post('admin-create-event', { title: 'Nekas', starts_at: at(20), ...body })
    ok(u.status === 400 && u.body.code === code && c.status === 400 && c.body.code === code, `2: ${code} ger 400 när ett event skapas och ändras`, [u, c])
  }
  ok((await q(`select count(*)::int c from events where title='Nekas'`))[0].c === 0, '2: inget nekat event skapades')
  ok((await post('admin-update-event', { event_id: other, city: 'Nacka' })).status === 404 && (await row(other)).city === null, '2: en annan arrangörs event går inte att ändra')

  // === 3. Skapa och duplicera ===
  r = await post('admin-create-event', { title: 'Skapad', starts_at: at(20), category: 'theatre', city: 'Nacka', family_friendly: true })
  const created = r.body.event?.id
  ok(r.status === 201 && same(await details(created), ['theatre', 'Nacka', true]), '3: nytt event får alla tre fälten', r)
  r = await post('admin-create-event', { title: 'Utan', starts_at: at(20) })
  ok(r.status === 201 && same(await details(r.body.event.id), [null, null, false]), '3: ett utkast kan skapas utan fälten', r)
  const copies = [await post('admin-duplicate-event', { event_id: created }), await post('admin-duplicate-event', { event_id: created })]
  for (const [i, c] of copies.entries()) ok(c.status === 201 && same(await details(c.body.event_id), ['theatre', 'Nacka', true]), `3: speltid ${i + 2}, skapad med Duplicera, får alla tre fälten`, c)

  // === 5. Ort ===
  await q(`update events set city='Sollentuna' where id=$1`, [other])
  await q(`update events set city='Hemlighult' where id=$1`, [otherDraft])
  await q(`update events set city='Demostad' where id=$1`, [demo])
  r = await post('admin-create-event', { title: 'Ort', starts_at: at(21), city: '  sollentuna ' })
  const cityEvent = r.body.event?.id
  ok(r.body.event?.city === 'Sollentuna', '5: "sollentuna" sparas som "Sollentuna", även från en annan arrangör', r)
  r = await post('admin-update-event', { event_id: created, city: 'SOLLENTUNA' })
  ok(r.body.event?.city === 'Sollentuna', '5: samma sak när ett event ändras', r)
  await q(`update events set city='sKövde' where id=$1`, [cityEvent])
  r = await post('admin-update-event', { event_id: cityEvent, city: 'Skövde' })
  ok(r.body.event?.city === 'Skövde', '5: en felstavad ort går att rätta', r)
  r = await call('admin-events', { token: a.token })
  ok(same(r.body.city_suggestions, ['Kista', 'Nacka', 'Skövde', 'Sollentuna']), '5: förslagen visar varken andras utkast eller demoeventet', r.body.city_suggestions)
  ok(r.body.events.find((e) => e.id === created)?.category === 'theatre', '5: admin-events har fälten')

  // === 4. app-events ===
  for (const c of EVENT_CATEGORIES) {
    await q(`update events set category=$1, family_friendly=true where id=$2`, [c.code, other])
    const list = (await call('app-events')).body, one = (await call('app-events?slug=annan')).body
    const e = list.events.find((x) => x.slug === 'annan')
    ok([e, one.event].every((x) => same([x.category, x.category_label, x.city, x.family_friendly], [c.code, c.label, 'Sollentuna', true])), `4: ${c.code} visas som ${c.label}`, e)
  }
  const list = (await call('app-events')).body
  const gammal = list.events.find((e) => e.slug === 'gammal')
  ok(same([gammal.category, gammal.category_label, gammal.city, gammal.family_friendly], [null, null, null, false]), '4: null när fälten saknas', gammal)
  const detail = (await call('app-events?slug=gammal')).body
  ok(validateEventList(list).length === 0 && validateEventDetail(detail).length === 0, '4: svaren följer kontraktet', [validateEventList(list), validateEventDetail(detail)])
  const NEW = ['category', 'category_label', 'city', 'family_friendly']
  const strip = (e) => Object.fromEntries(Object.entries(e).filter(([k]) => !NEW.includes(k)))
  const oldList = (await call('old:app-events')).body, oldDetail = (await call('old:app-events?slug=gammal')).body
  ok(oldList.events.length > 1 && same(list.events.map(strip), oldList.events) && same(strip(detail.event), oldDetail.event), '4: alla andra fält är identiska med före ändringen')
  await q(`alter table events drop constraint events_category_check`)
  await q(`update events set category='opera' where id=$1`, [other])
  const unknown = (await call('app-events?slug=annan')).body.event
  ok(unknown.category === null && unknown.category_label === null, '4: en kod som funktionen inte känner till ger null, inte fel', unknown)
  await q(`update events set category='music' where id=$1`, [other])
  await q(`alter table events add ${`constraint events_category_check ${inDb}`}`)

  // === 6. public-embed och public-events ===
  const current = await publicAnswers('')
  ok(same(current, await publicAnswers('old:')), '6: samma svar från ny och gammal kod')
  const untouched = (answers) => answers['public-embed?organizer=org-b']
  ok(same(untouched(current), untouched(before)), '6: samma svar som före migrationen, även när eventet har fått kategori och ort', untouched(current))
  ok(!/category|"city"|family_friendly/.test(JSON.stringify(current)), '6: inga nya fält')

  // === Adminformuläret i webbläsare ===
  const anon = jwt({ role: 'anon' })
  vite = spawn(join(repo, 'node_modules/.bin/vite'), ['--port', String(WEB_PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: repo, env: { ...process.env, VITE_SUPABASE_URL: h.url, VITE_SUPABASE_ANON_KEY: anon, VITE_SENTRY_DSN: '' }, stdio: 'ignore' })
  const web = `http://127.0.0.1:${WEB_PORT}`
  for (let i = 0; i < 60; i++) { if (await fetch(web).then((x) => x.ok, () => false)) break; await sleep(250) }
  browser = await chromium.launch()
  await q(`update events set title='Vinterföreställning', created_at=now() where id=$1`, [created])
  await q(`update events set title='Nyårskonsert' where id=$1`, [old])
  const errors = []
  const open = async (options) => {
    const context = await browser.newContext(options)
    await context.route((u) => u.hostname !== '127.0.0.1', (route) => route.abort())
    await context.addInitScript((s) => localStorage.setItem('sb-127-auth-token', s), JSON.stringify({ access_token: a.token, refresh_token: 'x', token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: a.id, aud: 'authenticated', email: 'test@example.com' } }))
    const page = await context.newPage()
    page.on('pageerror', (e) => errors.push(e.message))
    await page.goto(`${web}/#/admin`)
    await page.getByText('Vinterföreställning').first().waitFor()
    return page
  }
  const shot = async (page, name) => {
    if (!process.env.OUT_DIR) return
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(process.env.OUT_DIR, `${name}.png`), fullPage: false })
  }
  const showForm = (page) => page.getByLabel('Kategori').evaluate((el) => el.closest('.card').scrollIntoView({ block: 'start' }))
  const page = await open({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 })
  const phone = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
  for (const [p, name] of [[page, 'dator'], [phone, 'mobil']]) {
    await p.getByRole('button', { name: 'Ny föreställning' }).click()
    ok(await p.getByRole('combobox', { name: 'Ort', exact: true }).inputValue() === 'Sollentuna' && await p.getByLabel('Kategori').inputValue() === '', `formulär ${name}: orten är förifylld, kategorin måste väljas`)
    await p.getByLabel('Titel', { exact: true }).fill('Vårshow')
    await p.getByLabel('Plats', { exact: true }).fill('Aulan')
    await p.locator('form').getByLabel('Datum', { exact: true }).fill(at(30).slice(0, 10))
    await p.locator('form').getByLabel('Tid', { exact: true }).fill('18:00')
    ok(await p.getByRole('button', { name: 'Fortsätt' }).isDisabled(), `formulär ${name}: utan kategori går det inte vidare`)
    await p.getByLabel('Kategori').selectOption({ label: 'Föreläsning och samtal' })
    ok(await p.getByLabel('Kategori').evaluate((el) => { const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(el).font; return c.measureText(el.selectedOptions[0].text).width + 60 < el.clientWidth }), `formulär ${name}: det längsta kategorinamnet får plats`)
    await p.getByLabel('Kategori').selectOption({ label: 'Musikal och show' })
    await p.getByLabel('Passar barn').check()
    ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `formulär ${name}: inget sticker ut i sidled`)
    await showForm(p)
    await shot(p, `nytt-${name}`)
  }
  ok(same(await page.getByLabel('Kategori').locator('option').allInnerTexts(), ['Välj kategori', ...EVENT_CATEGORIES.map((c) => c.label)]), 'formulär: listan är samma som filens, i samma ordning')
  ok(same(await page.locator('datalist option').evaluateAll((all) => all.map((o) => o.value)), ['Kista', 'Nacka', 'Skövde', 'Sollentuna']), 'formulär: orter föreslås')
  await page.getByRole('combobox', { name: 'Ort', exact: true }).fill('nacka')
  await page.getByRole('button', { name: 'Fortsätt' }).click()
  await page.getByRole('button', { name: 'Fortsätt' }).click()
  await page.getByRole('button', { name: 'Publicera', exact: true }).click()
  await page.getByText('Föreställningen är publicerad.').waitFor()
  const spring = (await q(`select id, status from events where title='Vårshow'`))[0]
  ok(spring.status === 'published' && same(await details(spring.id), ['musical_show', 'Nacka', true]), 'formulär: eventet publiceras med alla tre fälten', await details(spring.id))

  // Redan publicerat utan fälten: påminnelse, men går att spara.
  for (const [p, name] of [[page, 'dator'], [phone, 'mobil']]) {
    if (name === 'mobil') await p.getByRole('button', { name: 'Avbryt' }).click()
    const card = p.locator('.admin-show', { hasText: 'Nyårskonsert' })
    ok(await card.getByText('Kategori eller ort saknas').isVisible(), `redigera ${name}: listan påminner`)
    await card.locator('.admin-time-date').click()
    ok(await p.getByText('Du kan spara även utan dem').isVisible() && await p.getByRole('combobox', { name: 'Ort', exact: true }).inputValue() === '', `redigera ${name}: formuläret påminner och gissar ingen ort`)
    ok(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `redigera ${name}: inget sticker ut i sidled`)
    await p.waitForTimeout(700)
    await showForm(p)
    await shot(p, `redigera-${name}`)
  }
  await page.getByRole('button', { name: 'Spara ändringar' }).click()
  await page.getByText('Redigerar:').waitFor({ state: 'detached' })
  ok(same(await details(old), [null, null, false]), 'redigera: sparas utan fälten')
  await page.locator('.admin-show', { hasText: 'Nyårskonsert' }).locator('.admin-time-date').click()
  await page.getByLabel('Kategori').selectOption('music')
  await page.getByRole('combobox', { name: 'Ort', exact: true }).fill('kista')
  await page.getByRole('button', { name: 'Spara ändringar' }).click()
  await page.getByText('Redigerar:').waitFor({ state: 'detached' })
  ok(same(await details(old), ['music', 'Kista', false]), 'redigera: fälten sparas', await details(old))
  await page.getByText('Kategori eller ort saknas').waitFor({ state: 'detached', timeout: 5000 })

  // Publicera ett utkast som saknar fälten: formuläret öppnas med förklaring.
  const row2 = page.locator('.admin-show', { hasText: 'Utan' })
  await row2.getByRole('button', { name: /Fler åtgärder/ }).click()
  await page.getByRole('menuitem', { name: 'Publicera' }).click()
  await page.getByText('Fyll i kategori och ort innan eventet publiceras.').waitFor()
  ok(await page.getByText('Redigerar: Utan').isVisible(), 'publicera utan fälten: formuläret öppnas med förklaringen')
  ok(errors.length === 0, 'inga fel i webbläsaren', errors)

  // Inga mejl: funktionerna importerar ingen mejlkod.
  for (const f of ['admin-create-event', 'admin-update-event']) {
    ok(!/import .*(mail|resend|broadcast)/i.test(readFileSync(join(repo, 'supabase/functions', f, 'index.ts'), 'utf8')), `${f} kan inte skicka mejl`)
  }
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
