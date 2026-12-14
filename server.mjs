// Kiln: type what app you want, get a working app with its own database, login,
// integrations and a public link. Built from Base44's public feature list only.
// Zero dependencies: Node's own http server, JSON files for storage, Gemini for the code.
import http from 'node:http'
import vm from 'node:vm'
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, cpSync, readdirSync } from 'node:fs'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.KILN_DATA || path.join(ROOT, 'data')
const PUBLIC = path.join(ROOT, 'public')
mkdirSync(path.join(DATA, 'apps'), { recursive: true })

// ---- engine log: every console line is streamed to /engine so the camera sees the real server
const logLines = []
const logClients = new Set()
const rawLog = console.log.bind(console)
console.log = (...a) => {
  const line = `${new Date().toTimeString().slice(0, 8)}  ${a.join(' ')}`
  rawLog(line)
  logLines.push(line)
  if (logLines.length > 300) logLines.shift()
  for (const c of logClients) c.write(`data: ${JSON.stringify(line)}\n\n`)
}

// ---- keys: GEMINI_API_KEY* from the environment, a .env next to this file, or KEYS_FILE
let fileEnv = {}
try {
  const f = process.env.KEYS_FILE || path.join(ROOT, '.env')
  fileEnv = Object.fromEntries(
    readFileSync(f, 'utf8').split('\n').filter((l) => /^[A-Z_0-9]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')])
  )
} catch {}
const env = { ...fileEnv, ...process.env }
const KEYS = [...new Set(Object.keys(env).filter((k) => /^GEMINI_API_KEY/.test(k) && env[k]).map((k) => env[k]))]
if (!KEYS.length) {
  console.error('No Gemini key. Put GEMINI_API_KEY=... in .env or the environment.')
  process.exit(1)
}
const PORT = Number(process.env.PORT || 4300)
// Code needs a strong model; the apps' own AI calls can use a fast one.
const CODE_MODELS = (env.CODE_MODELS || 'gemini-3.5-flash,gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-3.8-flash').split(',')
const FAST_MODELS = (env.FAST_MODELS || 'gemini-3.5-flash-lite,gemini-flash-lite-latest').split(',')

// ---- usage: every model call is counted, so the bill on screen is real
const usage = { calls: 0, tokensIn: 0, tokensOut: 0, retries: 0 }
let keyAt = 0
async function gemini(models, body) {
  let last = ''
  for (const model of models) {
    for (let i = 0; i < KEYS.length; i++) {
      const key = KEYS[(keyAt + i) % KEYS.length]
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000),
      }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: e.message } }) }))
      const json = await res.json().catch(() => ({}))
      if (res.ok) {
        keyAt = (keyAt + i) % KEYS.length
        usage.calls++
        usage.tokensIn += json.usageMetadata?.promptTokenCount || 0
        usage.tokensOut += json.usageMetadata?.candidatesTokenCount || 0
        return { model, text: json.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '' }
      }
      last = `${model} ${res.status} ${json.error?.message || ''}`.slice(0, 160)
      usage.retries++
      // 429/402/403 belong to one key, so try the next key. 503 "high demand" and time-outs
      // belong to the whole model, so other keys would only wait the same: go to the next model.
      if (![429, 402, 403].includes(res.status)) break
    }
    console.log(`MODEL  ${last} -> trying the next one`)
  }
  throw new Error(last)
}

// ---- storage: one folder per app: app.json (versions), db.json (rows, users), files/
const appDir = (id) => path.join(DATA, 'apps', id)
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return d } }
const loadApp = (id) => (/^[a-z0-9]{10}$/.test(id) ? readJson(path.join(appDir(id), 'app.json'), null) : null)
const saveApp = (a) => writeFileSync(path.join(appDir(a.id), 'app.json'), JSON.stringify(a, null, 1))
const dbCache = new Map()
function loadDb(id) {
  if (!dbCache.has(id)) dbCache.set(id, readJson(path.join(appDir(id), 'db.json'), { rows: {}, users: [], sessions: {}, outbox: [] }))
  return dbCache.get(id)
}
const saveDb = (id) => writeFileSync(path.join(appDir(id), 'db.json'), JSON.stringify(loadDb(id), null, 1))
const allApps = () => readdirSync(path.join(DATA, 'apps')).map(loadApp).filter(Boolean)
// A build cut off by a restart leaves an app with no versions: clear those at start.
for (const id of readdirSync(path.join(DATA, 'apps'))) {
  const a = readJson(path.join(DATA, 'apps', id, 'app.json'), null)
  if (!a || !a.versions?.length) rmSync(path.join(DATA, 'apps', id), { recursive: true, force: true })
}
const newId = () => randomBytes(8).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(10, 'x').slice(0, 10)
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'app'

// ---- the code writer: what Gemini is told about the platform it writes for
const SYSTEM = `You write complete single-file web apps for the Kiln platform.
Return JSON only: {"name": string, "summary": string, "entities": [{"name": PascalCase, "fields": {"field": "string|number|boolean|date|email|url"}, "required": [fields], "ownerOnly": boolean}], "seed": {"EntityName": [rows]}, "functions": [{"name": camelCase, "code": "body of an async function(input, ctx)"}], "html": string}.

The html is one full HTML document. Use <script src="https://cdn.tailwindcss.com"></script> for styling and plain modern JavaScript (no build step, no frameworks, no imports).
A global object "kiln" is already loaded on the page. Use ONLY it for data, never localStorage for app data:
- await kiln.entities.Name.list({ filter, sort: "-created_date", limit })  filter is Mongo style: {status: "open", price: {$gt: 10}, title: {$regex: "abc"}}
- await kiln.entities.Name.get(id), .create(obj), .update(id, patch), .delete(id)
- kiln.subscribe((event) => ...)  live changes from any user: {entity, op: "create"|"update"|"delete", row}
- await kiln.auth.signup(email, password, name), .login(email, password), .logout(), .me() -> user or null
- await kiln.ai.generate(prompt) -> string;  await kiln.ai.json(prompt) -> object
- await kiln.files.upload(fileInputElement.files[0]) -> {url}
- await kiln.email.send({to, subject, body})
- await kiln.functions.someName(input) -> result of a backend function you defined
Every row gets id, created_date, updated_date, created_by automatically.
If an entity is ownerOnly, users only ever see their own rows, and they must be logged in.
Backend function code runs on the server with ctx = {entities, user, ai}; ctx.entities.Name has the same list/get/create/update/delete. Only add functions when the app truly needs server logic.
Make it look like a polished modern product: real layout, spacing, empty states, loading states, mobile friendly. Show login only when the app needs accounts.
Give seed data of 3 to 6 realistic rows per entity so the app never looks empty. Never invent features the user did not ask for beyond what makes the app usable.`

function parseSpec(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/, '').replace(/```\s*$/, '')
  const spec = JSON.parse(t)
  if (typeof spec.html !== 'string' || !spec.html.includes('<')) throw new Error('model returned no html')
  spec.entities = Array.isArray(spec.entities) ? spec.entities.filter((e) => /^[A-Za-z][A-Za-z0-9]*$/.test(e?.name || '')) : []
  spec.functions = Array.isArray(spec.functions) ? spec.functions.filter((f) => /^[A-Za-z][A-Za-z0-9]*$/.test(f?.name || '') && typeof f.code === 'string') : []
  spec.seed = spec.seed && typeof spec.seed === 'object' ? spec.seed : {}
  return spec
}

async function writeApp(prompt) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now()
    const { model, text } = await gemini(CODE_MODELS, {
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.4 },
    })
    try {
      const spec = parseSpec(text)
      console.log(`WRITE  ${model} wrote ${spec.html.length.toLocaleString()} chars of app, ${spec.entities.length} tables, ${spec.functions.length} functions in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
      return spec
    } catch (e) {
      console.log(`ERROR  ${model} answer did not parse (${e.message}), retry ${attempt}`)
    }
  }
  throw new Error('the model did not return a usable app twice in a row')
}

// A new version keeps old rows; new tables get the seed rows once.
function applySpec(app, spec, note) {
  const db = loadDb(app.id)
  for (const e of spec.entities) {
    if (!db.rows[e.name]) {
      db.rows[e.name] = []
      // Owner-only rows would belong to nobody, so those tables start empty.
      if (!e.ownerOnly) for (const r of [].concat(spec.seed[e.name] || []).slice(0, 20)) {
        if (r && typeof r === 'object') db.rows[e.name].push(stamp({ ...r }, null))
      }
    }
  }
  saveDb(app.id)
  const v = { n: app.versions.length + 1, at: new Date().toISOString(), note, html: spec.html, entities: spec.entities, functions: spec.functions }
  app.versions.push(v)
  app.current = v.n
  if (spec.name && app.versions.length === 1) app.name = String(spec.name).slice(0, 60)
  saveApp(app)
  return v
}

const current = (app, n) => app.versions.find((v) => v.n === (n || app.current))

// ---- database rules: schema check, filters, owner-only rows
function stamp(row, user) {
  const now = new Date().toISOString()
  return { ...row, id: row.id && typeof row.id === 'string' ? row.id : randomBytes(6).toString('hex'), created_date: row.created_date || now, updated_date: now, created_by: row.created_by ?? user?.email ?? null }
}
function checkRow(ent, row, partial) {
  const errs = []
  for (const [f, type] of Object.entries(ent.fields || {})) {
    const v = row[f]
    if (v === undefined || v === null || v === '') {
      if (!partial && (ent.required || []).includes(f)) errs.push(`${f} is required`)
      continue
    }
    if (type === 'number' && typeof v !== 'number') row[f] = Number(v)
    if (type === 'number' && Number.isNaN(row[f])) errs.push(`${f} must be a number`)
    if (type === 'boolean' && typeof v !== 'boolean') row[f] = v === 'true' || v === true
    if (type === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v))) errs.push(`${f} must be an email`)
  }
  return errs
}
function matches(row, filter = {}) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = row[k]
    if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) return v === cond
    return Object.entries(cond).every(([op, x]) => {
      if (op === '$gt') return v > x
      if (op === '$gte') return v >= x
      if (op === '$lt') return v < x
      if (op === '$lte') return v <= x
      if (op === '$ne') return v !== x
      if (op === '$in') return [].concat(x).includes(v)
      if (op === '$nin') return ![].concat(x).includes(v)
      if (op === '$regex') { try { return new RegExp(x, 'i').test(String(v ?? '')) } catch { return false } }
      if (op === '$exists') return (v !== undefined) === !!x
      return false
    })
  })
}
function entitiesApi(app, user, live) {
  const db = loadDb(app.id)
  const v = current(app)
  const api = {}
  for (const ent of v.entities) {
    const rows = () => (db.rows[ent.name] ||= [])
    const visible = (r) => !ent.ownerOnly || (user && r.created_by === user.email)
    const need = () => { if (ent.ownerOnly && !user) throw Object.assign(new Error('log in first'), { code: 401 }) }
    api[ent.name] = {
      async list({ filter, sort, limit } = {}) {
        need()
        let out = rows().filter(visible).filter((r) => matches(r, filter || {}))
        if (sort) {
          const desc = sort.startsWith('-'), key = sort.replace(/^-/, '')
          out.sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (desc ? -1 : 1))
        }
        return out.slice(0, Math.min(Number(limit) || 500, 500))
      },
      async get(id) { need(); const r = rows().find((r) => r.id === id && visible(r)); if (!r) throw Object.assign(new Error('not found'), { code: 404 }); return r },
      async create(obj) {
        need()
        const row = { ...obj }
        delete row.id; delete row.created_by
        const errs = checkRow(ent, row, false)
        if (errs.length) throw Object.assign(new Error(errs.join(', ')), { code: 400 })
        const r = stamp(row, user)
        rows().push(r); saveDb(app.id); live(ent.name, 'create', r)
        return r
      },
      async update(id, patch) {
        need()
        const r = rows().find((r) => r.id === id && visible(r))
        if (!r) throw Object.assign(new Error('not found'), { code: 404 })
        const p = { ...patch }
        delete p.id; delete p.created_by; delete p.created_date
        const errs = checkRow(ent, p, true)
        if (errs.length) throw Object.assign(new Error(errs.join(', ')), { code: 400 })
        Object.assign(r, p, { updated_date: new Date().toISOString() }); saveDb(app.id); live(ent.name, 'update', r)
        return r
      },
      async delete(id) {
        need()
        const i = rows().findIndex((r) => r.id === id && visible(r))
        if (i < 0) throw Object.assign(new Error('not found'), { code: 404 })
        const [r] = rows().splice(i, 1); saveDb(app.id); live(ent.name, 'delete', r)
        return { ok: true }
      },
    }
  }
  return api
}

// ---- live updates per app (Server-Sent Events)
const liveClients = new Map()
function liveFor(appId) {
  return (entity, op, row) => {
    for (const c of liveClients.get(appId) || []) {
      if (c.ownerOnly.has(entity) && row.created_by !== c.user?.email) continue
      c.res.write(`data: ${JSON.stringify({ entity, op, row })}\n\n`)
    }
  }
}

// ---- auth per app: scrypt passwords, random session tokens
const hash = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`
const verify = (pw, stored) => { const [salt, h] = stored.split(':'); const a = Buffer.from(h, 'hex'), b = scryptSync(pw, salt, 32); return a.length === b.length && timingSafeEqual(a, b) }
function userFor(appId, req) {
  const tok = req.headers['x-kiln-session']
  if (!tok) return null
  const db = loadDb(appId)
  const email = db.sessions[tok]
  const u = email && db.users.find((u) => u.email === email)
  return u ? { email: u.email, name: u.name, id: u.id } : null
}

// ---- backend functions: model-written code runs in a separate VM context with a time limit.
// node:vm is not a security wall; Kiln is meant to run on your own machine.
async function runFunction(app, fn, input, user) {
  const ctx = {
    entities: entitiesApi(app, user, liveFor(app.id)),
    user,
    ai: { generate: (p) => aiText(p), json: (p) => aiJson(p) },
  }
  const sandbox = vm.createContext({ input, ctx, console: { log: (...a) => console.log(`FN     ${fn.name}:`, ...a) } })
  const run = vm.runInContext(`(async function (input, ctx) {\n${fn.code}\n})(input, ctx)`, sandbox, { timeout: 1000 })
  return Promise.race([run, new Promise((_, no) => setTimeout(() => no(new Error('function took over 10 s')), 10000))])
}
const aiText = async (p) => (await gemini(FAST_MODELS, { contents: [{ parts: [{ text: String(p).slice(0, 20000) }] }] })).text
const aiJson = async (p) => JSON.parse((await gemini(FAST_MODELS, { contents: [{ parts: [{ text: String(p).slice(0, 20000) }] }], generationConfig: { responseMimeType: 'application/json' } })).text)

// ---- serving a generated app: the SDK is put into the page (and Tailwind, if a smaller model forgot it)
function servePage(res, app, v, mode) {
  const tw = /cdn\.tailwindcss\.com/.test(v.html) ? '' : '<script src="https://cdn.tailwindcss.com"></script>'
  const inject = `<script>window.KILN={app:${JSON.stringify(app.id)},mode:${JSON.stringify(mode)}}</script><script src="/kiln-sdk.js"></script>${tw}`
  let html = v.html
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + inject) : inject + html
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

// ---- http helpers
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)) }
function body(req, limit = 1e6) {
  return new Promise((ok, no) => {
    const chunks = []; let n = 0
    req.on('data', (c) => { n += c.length; if (n > limit) { no(Object.assign(new Error('too large'), { code: 413 })); req.destroy() } else chunks.push(c) })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', no)
  })
}
const jsonBody = async (req) => { const b = await body(req); try { return b.length ? JSON.parse(b) : {} } catch { throw Object.assign(new Error('bad json'), { code: 400 }) } }
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain' }
function file(res, f) {
  if (!existsSync(f)) return send(res, 404, { error: 'not found' })
  res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream' })
  res.end(readFileSync(f))
}

// ---- builder API
async function builder(req, res, parts) {
  const [, , id, action] = parts // /api/apps/:id/:action
  if (req.method === 'GET' && !id) {
    return send(res, 200, allApps().sort((a, b) => b.created.localeCompare(a.created)).map((a) => ({ id: a.id, name: a.name, versions: a.versions.length, published: a.published || null, created: a.created })))
  }
  if (req.method === 'POST' && !id) {
    const { prompt } = await jsonBody(req)
    if (!prompt || prompt.length < 5) return send(res, 400, { error: 'describe the app in a sentence' })
    const app = { id: newId(), name: 'New app', created: new Date().toISOString(), prompt, versions: [], current: 0, chat: [], published: null, domains: [] }
    mkdirSync(path.join(appDir(app.id), 'files'), { recursive: true })
    saveApp(app)
    console.log(`BUILD  new app ${app.id}: "${prompt.slice(0, 80)}"`)
    try {
      const spec = await writeApp(`Build this app: ${prompt}`)
      applySpec(app, spec, 'first version')
      app.chat.push({ role: 'user', text: prompt }, { role: 'kiln', text: spec.summary || 'Built it.' })
      saveApp(app)
      console.log(`READY  ${app.name} v1 -> /preview/${app.id}/`)
      return send(res, 200, { id: app.id })
    } catch (e) {
      rmSync(appDir(app.id), { recursive: true, force: true })
      console.log(`ERROR  build failed: ${e.message}`)
      return send(res, 502, { error: e.message })
    }
  }
  const app = loadApp(id)
  if (!app) return send(res, 404, { error: 'no such app' })
  const v = current(app)
  if (req.method === 'GET' && !action) {
    return send(res, 200, { ...app, versions: app.versions.map(({ html, ...rest }) => ({ ...rest, size: html.length })), html: v?.html || '', entities: v?.entities || [], functions: v?.functions || [] })
  }
  if (req.method === 'DELETE' && !action) {
    rmSync(appDir(app.id), { recursive: true, force: true }); dbCache.delete(app.id)
    console.log(`DELETE app ${app.id}`)
    return send(res, 200, { ok: true })
  }
  if (req.method === 'GET' && action === 'data') {
    const db = loadDb(app.id)
    return send(res, 200, { rows: db.rows, users: db.users.map(({ password, ...u }) => u), outbox: db.outbox })
  }
  if (req.method === 'POST' && action === 'chat') {
    const { message, element } = await jsonBody(req)
    if (!message) return send(res, 400, { error: 'say what to change' })
    console.log(`EDIT   ${app.name}: "${message.slice(0, 80)}"${element ? ' (on a selected element)' : ''}`)
    const focus = element ? `\nThe user selected this element in the preview, change it in particular:\n${String(element).slice(0, 3000)}\n` : ''
    const spec = await writeApp(`Here is the current app as JSON:\n${JSON.stringify({ name: app.name, entities: v.entities, functions: v.functions, html: v.html })}\n${focus}\nChange it like this: ${message}\nReturn the whole updated app in the same JSON format, with summary = one short sentence saying what you changed. Keep everything else the same. Keep existing entity and field names so saved data still works; only add new ones.`)
    applySpec(app, spec, message.slice(0, 80))
    app.chat.push({ role: 'user', text: message }, { role: 'kiln', text: spec.summary || 'Done.' })
    saveApp(app)
    console.log(`READY  ${app.name} v${app.current}`)
    return send(res, 200, { version: app.current })
  }
  if (req.method === 'POST' && action === 'visual') {
    // Quick edit with no AI call: the selected text must appear exactly once in the source.
    const { oldText, newText, oldColor, newColor, classes } = await jsonBody(req)
    let html = v.html, changed = false
    if (oldText && newText && oldText !== newText) {
      const n = html.split(oldText).length - 1
      if (n !== 1) return send(res, 409, { error: n ? 'that text is in the page more than once, use chat instead' : 'that text is made by code, use chat instead' })
      html = html.replace(oldText, newText); changed = true
    }
    if (classes && newColor && oldColor && oldColor !== newColor) {
      const before = html
      const re = new RegExp(`class="${classes.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`)
      html = html.replace(re, `class="${classes.split(/\s+/).map((c) => (c === oldColor ? newColor : c)).join(' ')}"`)
      if (html === before) return send(res, 409, { error: 'could not find that element in the source, use chat instead' })
      changed = true
    }
    if (!changed) return send(res, 400, { error: 'nothing to change' })
    applySpec(app, { ...v, html }, `visual edit`)
    console.log(`VISUAL ${app.name}: edited in place, no AI call -> v${app.current}`)
    return send(res, 200, { version: app.current })
  }
  if (req.method === 'POST' && action === 'rollback') {
    const { version } = await jsonBody(req)
    const old = current(app, Number(version))
    if (!old) return send(res, 404, { error: 'no such version' })
    applySpec(app, { ...old, seed: {} }, `back to v${old.n}`)
    console.log(`ROLL   ${app.name}: v${old.n} restored as v${app.current}`)
    return send(res, 200, { version: app.current })
  }
  if (req.method === 'POST' && action === 'publish') {
    const { slug } = await jsonBody(req)
    const s = slugify(slug || app.name)
    const taken = allApps().find((a) => a.id !== app.id && a.published?.slug === s)
    if (taken) return send(res, 409, { error: `"${s}" is taken` })
    app.published = { slug: s, version: app.current, at: new Date().toISOString() }
    saveApp(app)
    console.log(`LIVE   ${app.name} v${app.current} published at /p/${s}/`)
    return send(res, 200, app.published)
  }
  if (req.method === 'POST' && action === 'unpublish') {
    app.published = null; saveApp(app)
    return send(res, 200, { ok: true })
  }
  if (req.method === 'POST' && action === 'domain') {
    const { domain } = await jsonBody(req)
    const d = String(domain || '').toLowerCase().trim()
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return send(res, 400, { error: 'that is not a domain' })
    if (!app.published) return send(res, 400, { error: 'publish first' })
    if (allApps().some((a) => a.id !== app.id && a.domains?.includes(d))) return send(res, 409, { error: 'domain in use' })
    app.domains = [...new Set([...(app.domains || []), d])]; saveApp(app)
    console.log(`DOMAIN ${d} -> ${app.name}. Point its DNS A record at this server.`)
    return send(res, 200, { domains: app.domains })
  }
  if (req.method === 'POST' && action === 'duplicate') {
    const copy = { ...app, id: newId(), name: `${app.name} copy`, created: new Date().toISOString(), published: null, domains: [] }
    mkdirSync(appDir(copy.id), { recursive: true })
    cpSync(appDir(app.id), appDir(copy.id), { recursive: true })
    const db = readJson(path.join(appDir(copy.id), 'db.json'), null)
    if (db) { db.users = []; db.sessions = {}; db.outbox = []; writeFileSync(path.join(appDir(copy.id), 'db.json'), JSON.stringify(db)) }
    saveApp(copy)
    console.log(`COPY   ${app.name} -> ${copy.id}`)
    return send(res, 200, { id: copy.id })
  }
  send(res, 404, { error: 'unknown action' })
}

// ---- the API every generated app talks to: /a/:id/api/...
async function runtime(req, res, app, rest, mode) {
  const user = userFor(app.id, req)
  const db = loadDb(app.id)
  const live = liveFor(app.id)
  const [kind, name, rowId] = rest
  if (kind === 'entities') {
    const api = entitiesApi(app, user, live)[name]
    if (!api) return send(res, 404, { error: `no table ${name}` })
    if (req.method === 'GET' && !rowId) {
      const u = new URL(req.url, 'http://x')
      const filter = u.searchParams.get('filter') ? JSON.parse(u.searchParams.get('filter')) : {}
      return send(res, 200, await api.list({ filter, sort: u.searchParams.get('sort') || '', limit: u.searchParams.get('limit') }))
    }
    if (req.method === 'GET') return send(res, 200, await api.get(rowId))
    if (req.method === 'POST') return send(res, 200, await api.create(await jsonBody(req)))
    if (req.method === 'PATCH') return send(res, 200, await api.update(rowId, await jsonBody(req)))
    if (req.method === 'DELETE') return send(res, 200, await api.delete(rowId))
  }
  if (kind === 'auth') {
    if (name === 'me') return send(res, 200, user)
    if (name === 'logout') { delete db.sessions[req.headers['x-kiln-session']]; saveDb(app.id); return send(res, 200, { ok: true }) }
    const { email, password, name: full } = await jsonBody(req)
    const em = String(email || '').toLowerCase().trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) return send(res, 400, { error: 'enter a valid email' })
    if (name === 'signup' && String(password || '').length < 6) return send(res, 400, { error: 'password needs 6 or more characters' })
    let u = db.users.find((u) => u.email === em)
    if (name === 'signup') {
      if (u) return send(res, 409, { error: 'that email already has an account' })
      u = { id: randomBytes(6).toString('hex'), email: em, name: String(full || em.split('@')[0]).slice(0, 60), password: hash(password), created_date: new Date().toISOString() }
      db.users.push(u)
      console.log(`AUTH   ${app.name}: new user signed up`)
    } else if (name === 'login') {
      if (!u || !verify(String(password || ''), u.password)) return send(res, 401, { error: 'wrong email or password' })
    } else return send(res, 404, { error: 'unknown auth call' })
    const token = randomBytes(24).toString('base64url')
    db.sessions[token] = u.email; saveDb(app.id)
    return send(res, 200, { token, user: { email: u.email, name: u.name, id: u.id } })
  }
  if (kind === 'ai' && req.method === 'POST') {
    const { prompt, json } = await jsonBody(req)
    const t0 = Date.now()
    const out = json ? await aiJson(prompt) : await aiText(prompt)
    console.log(`AI     ${app.name}: answered in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    return send(res, 200, { result: out })
  }
  if (kind === 'files' && req.method === 'POST') {
    const name0 = String(req.headers['x-filename'] || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60)
    const buf = await body(req, 10e6)
    const fname = `${randomBytes(5).toString('hex')}-${name0}`
    mkdirSync(path.join(appDir(app.id), 'files'), { recursive: true })
    writeFileSync(path.join(appDir(app.id), 'files', fname), buf)
    console.log(`FILE   ${app.name}: ${name0}, ${(buf.length / 1024).toFixed(0)} KB stored`)
    return send(res, 200, { url: `/a/${app.id}/files/${fname}` })
  }
  if (kind === 'email' && req.method === 'POST') {
    const { to, subject, body: text } = await jsonBody(req)
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(to || ''))) return send(res, 400, { error: 'bad recipient' })
    // No mail server here: mail goes to the app's outbox, which the builder shows.
    db.outbox.push({ to, subject: String(subject || '').slice(0, 200), body: String(text || '').slice(0, 5000), at: new Date().toISOString() })
    saveDb(app.id)
    console.log(`EMAIL  ${app.name}: "${String(subject || '').slice(0, 50)}" queued in outbox`)
    return send(res, 200, { ok: true })
  }
  if (kind === 'fn' && req.method === 'POST') {
    const v = current(app, mode.version)
    const fn = v.functions.find((f) => f.name === name)
    if (!fn) return send(res, 404, { error: `no function ${name}` })
    const t0 = Date.now()
    const out = await runFunction(app, fn, await jsonBody(req), user)
    console.log(`FN     ${app.name}.${name} ran in ${Date.now() - t0} ms`)
    return send(res, 200, { result: out ?? null })
  }
  if (kind === 'live') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    res.write(': hi\n\n')
    const tok = new URL(req.url, 'http://x').searchParams.get('s')
    const u = tok ? userFor(app.id, { headers: { 'x-kiln-session': tok } }) : null
    const c = { res, user: u, ownerOnly: new Set(current(app).entities.filter((e) => e.ownerOnly).map((e) => e.name)) }
    if (!liveClients.has(app.id)) liveClients.set(app.id, new Set())
    liveClients.get(app.id).add(c)
    const ping = setInterval(() => res.write(': ping\n\n'), 25000)
    req.on('close', () => { clearInterval(ping); liveClients.get(app.id)?.delete(c) })
    return
  }
  send(res, 404, { error: 'unknown call' })
}

// ---- router
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x')
    const parts = url.pathname.split('/').filter(Boolean)
    const host = String(req.headers.host || '').split(':')[0].toLowerCase()

    // A custom domain serves only its published app.
    const byDomain = host && !['localhost', '127.0.0.1'].includes(host) && allApps().find((a) => a.domains?.includes(host) && a.published)
    if (byDomain && parts[0] !== 'a' && parts[0] !== 'kiln-sdk.js') return servePage(res, byDomain, current(byDomain, byDomain.published.version), 'live')

    if (parts[0] === 'api' && parts[1] === 'apps') return await builder(req, res, parts)
    if (parts[0] === 'api' && parts[1] === 'usage') return send(res, 200, usage)
    if (parts[0] === 'api' && parts[1] === 'log') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      for (const l of logLines) res.write(`data: ${JSON.stringify(l)}\n\n`)
      logClients.add(res); req.on('close', () => logClients.delete(res))
      return
    }
    if (parts[0] === 'preview' || parts[0] === 'p') {
      const app = parts[0] === 'preview' ? loadApp(parts[1]) : allApps().find((a) => a.published?.slug === parts[1])
      if (!app) return send(res, 404, { error: 'no such app' })
      if (!url.pathname.endsWith('/') && parts.length === 2) { res.writeHead(301, { location: url.pathname + '/' }); return res.end() }
      const n = parts[0] === 'p' ? app.published.version : Number(url.searchParams.get('v')) || app.current
      const v = current(app, n)
      if (!v) return send(res, 404, { error: 'no such version' })
      return servePage(res, app, v, parts[0] === 'p' ? 'live' : 'preview')
    }
    if (parts[0] === 'a') {
      const app = loadApp(parts[1])
      if (!app) return send(res, 404, { error: 'no such app' })
      if (parts[2] === 'files') return file(res, path.join(appDir(app.id), 'files', path.basename(parts[3] || '')))
      if (parts[2] === 'api') {
        const ref = req.headers.referer ? new URL(req.headers.referer) : null
        const version = ref?.pathname.startsWith('/p/') ? app.published?.version : Number(ref?.searchParams.get('v')) || undefined
        return await runtime(req, res, app, parts.slice(3), { version })
      }
    }
    if (url.pathname === '/kiln-sdk.js') return file(res, path.join(PUBLIC, 'sdk.js'))
    if (url.pathname === '/' || url.pathname === '/index.html') return file(res, path.join(PUBLIC, 'index.html'))
    if (url.pathname === '/engine') return file(res, path.join(PUBLIC, 'engine.html'))
    return send(res, 404, { error: 'not found' })
  } catch (e) {
    const code = e.code && Number.isInteger(e.code) ? e.code : 500
    if (code === 500) console.log(`ERROR  ${req.method} ${req.url}: ${e.message}`)
    if (!res.headersSent) send(res, code, { error: e.message })
  }
})
server.listen(PORT, () => console.log(`KILN   up on http://localhost:${PORT} with ${KEYS.length} Gemini key(s)`))
