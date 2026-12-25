// Lokal testmiljö för edge-funktionerna: de riktiga funktionerna i Deno
// mot en riktig Postgres + PostgREST, med alla migrationer i repot. Rör
// aldrig produktionen. Används av check-scanner-access-e2e.mjs och
// check-app-api-e2e.mjs.
//
// Kräver: Postgres 16 lokalt (initdb/pg_ctl), Docker, Deno, git och `pg`:
//   npm i --no-save pg@8 deno@2
// PGBIN pekar ut Postgres (standard /usr/lib/postgresql/16/bin), DENO Deno.
import { execFileSync, spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export const repo = fileURLToPath(new URL('..', import.meta.url))
const PGBIN = process.env.PGBIN ?? '/usr/lib/postgresql/16/bin'
const JWT_SECRET = randomBytes(32).toString('hex')


export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, label) {
  for (let i = 0; i < 150; i++) {
    try { if (await fn()) return } catch { /* inte uppe än */ }
    await sleep(200)
  }
  throw new Error(`${label} startade inte`)
}

/** Startar databasen och funktionerna. `functions` körs från arbetskopian,
 * `oldFunctions` från committen `baseline` och nås som 'old:<namn>'.
 * `portBase` skiljer körningar åt, så att två test kan gå samtidigt. */
export async function startHarness({ name, portBase, functions, oldFunctions = [], baseline, env = {}, imports = {} }) {
  const PG_PORT = portBase, REST_PORT = portBase + 100, GATE_PORT = portBase + 101
  const CONTAINER = `${name}-postgrest`
  const h = { rtt: 0 } // fördröjning i ms per databasanrop, går att ändra under körningen
  const work = mkdtempSync(join(tmpdir(), `${name}-`))
  chmodSync(work, 0o777)
  const children = []
  const asPostgres = process.getuid?.() === 0 ? ['runuser', ['-u', 'postgres', '--']] : null
  const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'pipe', ...opts })
  const pgRun = (bin, args) =>
    asPostgres ? run(asPostgres[0], [...asPostgres[1], `${PGBIN}/${bin}`, ...args], { stdio: 'ignore' }) : run(`${PGBIN}/${bin}`, args, { stdio: 'ignore' })

  function cleanup() {
    for (const c of children) c.kill('SIGKILL')
    try { run('docker', ['rm', '-f', CONTAINER]) } catch { /* fanns inte */ }
    try { pgRun('pg_ctl', ['-D', join(work, 'pg'), '-m', 'immediate', 'stop']) } catch { /* inte startad */ }
    try { run('git', ['-C', repo, 'worktree', 'remove', '--force', join(work, 'baseline')]) } catch { /* fanns inte */ }
    rmSync(work, { recursive: true, force: true })
  }

  const ports = {}
  const users = new Map() // JWT -> användar-id, i stället för Supabase Auth

  try {
    // === Databas ===
    pgRun('initdb', ['-D', join(work, 'pg'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8'])
    pgRun('pg_ctl', ['-D', join(work, 'pg'), '-w', '-o', `-p ${PG_PORT} -k ${work}`, '-l', join(work, 'pg.log'), 'start'])
    const pool = new pg.Pool({ host: '127.0.0.1', port: PG_PORT, user: 'postgres', database: 'postgres' })
    const q = async (sql, params) => (await pool.query(sql, params)).rows
    // Det som Supabase tillhandahåller: roller, standardrättigheter och tomma
    // stubbar för auth, storage och pg_cron.
    await pool.query(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      create role supabase_admin nologin; create role authenticator login noinherit; grant anon, authenticated, service_role to authenticator;
      grant usage on schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      create schema auth; create table auth.users (id uuid primary key, email text);
      create function auth.uid() returns uuid language sql as 'select null::uuid';
      create function auth.jwt() returns jsonb language sql as $$select '{}'::jsonb$$;
      grant usage on schema auth to anon, authenticated, service_role;
      create schema storage; create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid, bucket_id text, name text, owner uuid);
      create schema cron; create table cron.job (jobid bigserial, jobname text unique, schedule text, command text);
      create function cron.schedule(text, text, text) returns bigint language sql as
        'insert into cron.job(jobname, schedule, command) values ($1,$2,$3) on conflict (jobname) do update set command = excluded.command returning jobid';
      create function cron.unschedule(bigint) returns boolean language sql as 'delete from cron.job where jobid=$1 returning true';
      create function cron.unschedule(text) returns boolean language sql as 'delete from cron.job where jobname=$1 returning true';
    `)
    const dir = join(repo, 'supabase/migrations')
    for (const file of readdirSync(dir).sort()) {
      const sql = readFileSync(join(dir, file), 'utf8').replace(/create extension if not exists pg_cron[^;]*;/g, '')
      // Policyn heter "är läsbara" i den första migrationen men "ar lasbara" i
      // produktionen, som arkivmigrationen utgår från.
      if (file.includes('_archive')) await pool.query(`do $$ begin alter policy "Publika events är läsbara för alla" on events rename to "Publika events ar lasbara for alla"; exception when undefined_object then null; end $$`)
      try { await pool.query(sql) } catch (e) { throw new Error(`${file}: ${e.message}`) }
    }
    // Borttagen för hand i produktionen efter kundvagnsmigrationen.
    await q(`alter table orders alter column qty drop not null`)

    // === PostgREST bakom en liten gateway (/rest/v1, /auth/v1, fördröjning) ===
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const jwt = (payload) => {
      const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`
      return `${head}.${createHmac('sha256', JWT_SECRET).update(head).digest('base64url')}`
    }
    const SERVICE_KEY = jwt({ role: 'service_role' })
    run('docker', ['run', '-d', '--rm', '--name', CONTAINER, '--network', 'host',
      '-e', `PGRST_DB_URI=postgres://authenticator@127.0.0.1:${PG_PORT}/postgres`,
      '-e', 'PGRST_DB_SCHEMAS=public', '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', `PGRST_JWT_SECRET=${JWT_SECRET}`,
      '-e', `PGRST_SERVER_PORT=${REST_PORT}`, 'postgrest/postgrest:v13.0.5'])
    const keepAlive = new http.Agent({ keepAlive: true })
    http.createServer((req, res) => {
      if (req.url.startsWith('/auth/v1/user')) {
        const id = users.get((req.headers.authorization ?? '').replace('Bearer ', ''))
        res.writeHead(id ? 200 : 401, { 'content-type': 'application/json' })
        return res.end(JSON.stringify(id ? { id, aud: 'authenticated', email: 'test@example.com' } : { msg: 'invalid' }))
      }
      // Webbläsartest når funktionerna på samma adress som i Supabase.
      const fn = /^\/functions\/v1\/([a-z-]+)(.*)$/.exec(req.url)
      if (fn) return proxy(ports[fn[1]], `/${fn[2]}`, 0)
      if (req.url.startsWith('/storage/v1/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return req.resume().on('end', () => res.end(req.url.includes('/object/list/') ? '[]' : '{"Key":"x","Id":"x"}'))
      }
      proxy(REST_PORT, req.url.replace(/^\/rest\/v1/, ''), h.rtt)
      function proxy(port, path, delay) { setTimeout(() => {
        const up = http.request({ host: '127.0.0.1', port, path, method: req.method, headers: req.headers, agent: keepAlive },
          (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
        up.on('error', () => { res.writeHead(502); res.end() })
        req.pipe(up)
      }, delay) }
    }).listen(GATE_PORT).unref()
    await until(async () => (await fetch(`http://127.0.0.1:${GATE_PORT}/rest/v1/organizers?select=id&limit=1`)).ok, 'PostgREST')

    // === Funktionerna, nya och gamla ===
    if (oldFunctions.length) run('git', ['-C', repo, 'worktree', 'add', '--detach', join(work, 'baseline'), baseline])
    const importMap = join(work, 'import_map.json')
    writeFileSync(importMap, JSON.stringify({ imports: { 'https://esm.sh/@supabase/supabase-js@2': 'npm:@supabase/supabase-js@2', ...imports } }))
    const denoBin = process.env.DENO ?? 'deno'
    let nextPort = portBase + 200
    mkdirSync(join(work, 'run'))
    function serve(name, root, extra = {}) {
      const port = nextPort++
      const child = spawn(denoBin, ['run', '-A', '--no-check', '--no-lock', '--node-modules-dir=none', `--import-map=${importMap}`, join(root, 'supabase/functions', name, 'index.ts')], {
        cwd: join(work, 'run'),
        env: { ...process.env, DENO_NO_UPDATE_CHECK: '1', DENO_SERVE_ADDRESS: `tcp:127.0.0.1:${port}`, SUPABASE_URL: `http://127.0.0.1:${GATE_PORT}`,
          SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, FRONTEND_BASE_URL: 'https://biljetter.example.se', SENTRY_DSN: '', ...env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.log = ''
      for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { child.log += d; if (process.env.VERBOSE) process.stderr.write(d) })
      children.push(child)
      return port
    }
    for (const f of functions) ports[f] = serve(f, repo)
    for (const f of oldFunctions) ports[`old:${f}`] = serve(f, join(work, 'baseline'))
    for (const [name, port] of Object.entries(ports)) {
      await until(async () => (await fetch(`http://127.0.0.1:${port}`, { method: 'OPTIONS' })).ok, name)
    }
    // name kan ha en frågedel: 'order-status?order_id=...'
    async function call(target, { token, body, method, headers = {}, raw = false, text = false } = {}) {
      const [name, query] = target.split('?')
      const res = await fetch(`http://127.0.0.1:${ports[name]}/${query ? `?${query}` : ''}`, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      })
      return { status: res.status, body: text ? await res.text() : await res.json(), ...(raw ? { headers: res.headers } : {}) }
    }

    return Object.assign(h, { pool, q, call, jwt, users, cleanup, work, serve, url: `http://127.0.0.1:${GATE_PORT}`, restUrl: `http://127.0.0.1:${GATE_PORT}/rest/v1`, logs: () => children.map((c) => c.log).join('\n') })
  } catch (e) {
    for (const c of children) if (/error/i.test(c.log)) console.error(c.log.slice(-1500))
    cleanup()
    throw e
  }
}
