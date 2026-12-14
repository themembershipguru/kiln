// The kiln object every generated app uses: database, login, AI, files, email, functions, live updates.
;(() => {
  const APP = window.KILN.app
  const BASE = `/a/${APP}/api`
  const KEY = `kiln_session_${APP}`
  const token = () => localStorage.getItem(KEY)
  async function call(method, url, data, raw) {
    const headers = {}
    if (token()) headers['x-kiln-session'] = token()
    if (data !== undefined && !raw) headers['content-type'] = 'application/json'
    if (raw) headers['x-filename'] = data.name || 'file'
    const res = await fetch(BASE + url, { method, headers, body: raw ? data : data === undefined ? undefined : JSON.stringify(data) })
    const out = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(out.error || `request failed (${res.status})`)
    return out
  }
  const table = (name) => ({
    list: ({ filter, sort, limit } = {}) => {
      const q = new URLSearchParams()
      if (filter) q.set('filter', JSON.stringify(filter))
      if (sort) q.set('sort', sort)
      if (limit) q.set('limit', limit)
      return call('GET', `/entities/${name}?${q}`)
    },
    filter: (filter, sort, limit) => table(name).list({ filter, sort, limit }),
    get: (id) => call('GET', `/entities/${name}/${encodeURIComponent(id)}`),
    create: (obj) => call('POST', `/entities/${name}`, obj),
    update: (id, patch) => call('PATCH', `/entities/${name}/${encodeURIComponent(id)}`, patch),
    delete: (id) => call('DELETE', `/entities/${name}/${encodeURIComponent(id)}`),
  })
  const listeners = new Set()
  let source = null
  function connect() {
    if (source) source.close()
    source = new EventSource(`${BASE}/live${token() ? `?s=${encodeURIComponent(token())}` : ''}`)
    source.onmessage = (e) => { const ev = JSON.parse(e.data); for (const f of listeners) try { f(ev) } catch (err) { console.error(err) } }
  }
  const session = async (p) => { const out = await p; localStorage.setItem(KEY, out.token); if (listeners.size) connect(); return out.user }
  window.kiln = {
    entities: new Proxy({}, { get: (_, name) => table(String(name)) }),
    auth: {
      signup: (email, password, name) => session(call('POST', '/auth/signup', { email, password, name })),
      login: (email, password) => session(call('POST', '/auth/login', { email, password })),
      logout: async () => { await call('POST', '/auth/logout', {}).catch(() => {}); localStorage.removeItem(KEY); if (listeners.size) connect() },
      me: () => (token() ? call('GET', '/auth/me') : Promise.resolve(null)),
    },
    ai: {
      generate: async (prompt) => (await call('POST', '/ai', { prompt })).result,
      json: async (prompt) => (await call('POST', '/ai', { prompt, json: true })).result,
    },
    files: { upload: (file) => call('POST', '/files', file, true) },
    email: { send: (msg) => call('POST', '/email', msg) },
    functions: new Proxy({}, { get: (_, name) => async (input) => (await call('POST', `/fn/${String(name)}`, input ?? {})).result }),
    subscribe(fn) { listeners.add(fn); if (!source) connect(); return () => listeners.delete(fn) },
  }
  // In the builder's preview, report errors so the builder can offer "fix it".
  if (window.KILN.mode === 'preview' && window.parent !== window) {
    window.addEventListener('error', (e) => window.parent.postMessage({ kiln: 'error', message: String(e.message) }, '*'))
    window.addEventListener('unhandledrejection', (e) => window.parent.postMessage({ kiln: 'error', message: String(e.reason?.message || e.reason) }, '*'))
  }
})()
