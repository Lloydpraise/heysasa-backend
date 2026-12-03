// A small stand-in for Supabase's REST API (PostgREST) over a LOCAL Postgres, for load tests only.
//
// It speaks the subset of PostgREST that supabase-js sends from the engine and the dashboard, and it copies the
// limits a real Supabase project puts on every request, because those limits are what break at scale:
//   - MAX_ROWS (default 1000): a GET returns at most this many rows, silently, like Supabase's "Max rows" setting.
//   - URL_LIMIT (default 8000 chars): a longer request URL is refused (the API gateway does the same), which is what
//     a big .in('id', [...]) filter runs into.
//   - STATEMENT_TIMEOUT_MS for non-service keys (default 8000, Supabase's default for the authenticated role).
// It never talks to the internet and never touches the live database.
//
// Not supported (answers 400 so a test notices): embedded resources in select (table(col)), JSON path operators.
//
// Run: node loadtest/pgrest-emulator.js   (env: PGURL, PORT, MAX_ROWS, URL_LIMIT)
import http from 'node:http'
import pg from 'pg'

const PORT = Number(process.env.PORT || 54321)
const MAX_ROWS = Number(process.env.MAX_ROWS || 1000)
const URL_LIMIT = Number(process.env.URL_LIMIT || 8000)
const STATEMENT_TIMEOUT_MS = Number(process.env.STATEMENT_TIMEOUT_MS || 8000)
// Round trip to a real Supabase project from the server (the local database answers in ~1 ms, which flatters
// anything that makes one request per row). 0 = off.
const LATENCY_MS = Number(process.env.LATENCY_MS || 0)
const pool = new pg.Pool({ connectionString: process.env.PGURL || 'postgres://postgres:sim@127.0.0.1:5432/sim', max: 20 })

// ── stats, read by the load scripts at /__stats ───────────────────────────────────────────
const stats = { requests: 0, byKey: {}, capped: {}, urlRefused: 0, errors: {}, maxUrl: 0, egressBytes: 0, egressByKey: {} }
const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n }

const ident = (name) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw httpError(400, `bad identifier ${name}`)
  return `"${name}"`
}
function httpError(status, message, code = 'EMU') { const e = new Error(message); e.status = status; e.code = code; return e }

// ── column metadata (types for casting filter values) ─────────────────────────────────────
const colCache = new Map()
async function columnsOf(client, table) {
  if (colCache.has(table)) return colCache.get(table)
  const { rows } = await client.query(
    `select column_name, data_type, udt_name from information_schema.columns where table_schema='public' and table_name=$1`, [table])
  if (!rows.length) {
    const v = await client.query(`select 1 from information_schema.views where table_schema='public' and table_name=$1`, [table])
    if (!v.rows.length) throw httpError(404, `relation "public.${table}" does not exist`, '42P01')
  }
  const map = new Map(rows.map(r => [r.column_name, r]))
  colCache.set(table, map)
  return map
}

// ── filter parsing ─────────────────────────────────────────────────────────────────────────
// splits "a,b,(c,d),\"e,f\"" at top-level commas
function splitTop(s) {
  const out = []; let depth = 0, cur = '', q = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '"' && s[i - 1] !== '\\') q = !q
    if (!q && ch === '(') depth++
    if (!q && ch === ')') depth--
    if (!q && depth === 0 && ch === ',') { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur !== '') out.push(cur)
  return out
}
const unquote = (v) => (v.startsWith('"') && v.endsWith('"')) ? v.slice(1, -1).replace(/\\"/g, '"') : v

function opSql(col, opExpr, params, cols) {
  const meta = cols?.get(col)
  const ty = meta ? (meta.data_type === 'ARRAY' ? null : (meta.data_type === 'USER-DEFINED' ? meta.udt_name : meta.udt_name)) : null
  const cast = ty ? `::${ty}` : ''
  let negate = false
  let expr = opExpr
  if (expr.startsWith('not.')) { negate = true; expr = expr.slice(4) }
  const dot = expr.indexOf('.')
  const op = dot === -1 ? expr : expr.slice(0, dot)
  const raw = dot === -1 ? '' : expr.slice(dot + 1)
  const c = ident(col)
  const p = (v) => { params.push(v); return `$${params.length}` }
  let sql
  switch (op) {
    case 'eq': sql = `${c} = ${p(unquote(raw))}${cast}`; break
    case 'neq': sql = `${c} <> ${p(unquote(raw))}${cast}`; break
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const sym = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[op]
      sql = `${c} ${sym} ${p(unquote(raw))}${cast}`; break
    }
    case 'like': sql = `${c}::text like ${p(unquote(raw).replace(/\*/g, '%'))}`; break
    case 'ilike': sql = `${c}::text ilike ${p(unquote(raw).replace(/\*/g, '%'))}`; break
    case 'is': {
      const v = raw.toLowerCase()
      sql = v === 'null' ? `${c} is null` : v === 'true' ? `${c} is true` : v === 'false' ? `${c} is false` : `${c} is unknown`; break
    }
    case 'in': {
      const inner = raw.replace(/^\(/, '').replace(/\)$/, '')
      const vals = inner === '' ? [] : splitTop(inner).map(unquote)
      sql = vals.length ? (ty ? `${c} = any(${p(vals)}::${ty}[])` : `${c}::text = any(${p(vals)}::text[])`) : 'false'; break
    }
    case 'cs': sql = `${c} @> ${p(raw.startsWith('{') ? raw : raw)}`; break
    case 'ov': sql = `${c} && ${p(raw.replace(/^\(/, '{').replace(/\)$/, '}'))}`; break
    default: throw httpError(400, `emulator: operator ${op} not supported`)
  }
  return negate ? `not (${sql})` : sql
}

// "a.eq.1" | "and(...)" | "or(...)" | "not.and(...)"
function logicItem(item, params, cols) {
  let negate = false
  let s = item
  if (s.startsWith('not.')) { negate = true; s = s.slice(4) }
  const m = s.match(/^(and|or)\((.*)\)$/s)
  let sql
  if (m) sql = logicTree(m[1], m[2], params, cols)
  else {
    const dot = s.indexOf('.')
    sql = opSql(s.slice(0, dot), s.slice(dot + 1), params, cols)
  }
  return negate ? `not (${sql})` : sql
}
function logicTree(kind, inner, params, cols) {
  const parts = splitTop(inner).map(it => logicItem(it, params, cols))
  return `(${parts.join(kind === 'and' ? ' and ' : ' or ')})`
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])
function whereClause(searchParams, params, cols) {
  const clauses = []
  for (const [key, value] of searchParams.entries()) {
    if (RESERVED.has(key) || key.includes('.')) continue
    if (key === 'or' || key === 'and') clauses.push(logicTree(key, value.replace(/^\(/, '').replace(/\)$/, ''), params, cols))
    else if (key === 'not.or' || key === 'not.and') clauses.push(`not ${logicTree(key.slice(4), value.replace(/^\(/, '').replace(/\)$/, ''), params, cols)}`)
    else clauses.push(opSql(key, value, params, cols))
  }
  return clauses.length ? `where ${clauses.join(' and ')}` : ''
}

function selectList(select) {
  if (!select || select === '*') return '*'
  const cols = splitTop(select.replace(/\s+/g, ''))
  return cols.map(col => {
    if (col.includes('(')) throw httpError(400, `emulator: embedded select "${col}" not supported`)
    if (col === '*') return '*'
    let alias = null, name = col
    if (col.includes(':')) [alias, name] = col.split(':')
    let cast = null
    if (name.includes('::')) [name, cast] = name.split('::')
    const expr = cast ? `${ident(name)}::${cast}` : ident(name)
    return alias ? `${expr} as ${ident(alias)}` : (cast ? `${expr} as ${ident(name)}` : expr)
  }).join(', ')
}

function orderClause(order) {
  if (!order) return ''
  return 'order by ' + order.split(',').map(part => {
    const [col, ...mods] = part.split('.')
    let dir = 'asc', nulls = ''
    for (const m of mods) {
      if (m === 'desc' || m === 'asc') dir = m
      if (m === 'nullsfirst') nulls = ' nulls first'
      if (m === 'nullslast') nulls = ' nulls last'
    }
    return `${ident(col)} ${dir}${nulls}`
  }).join(', ')
}

function preferOf(req) {
  const out = {}
  for (const part of String(req.headers['prefer'] || '').split(',')) {
    const [k, v] = part.trim().split('=')
    if (k) out[k] = v ?? true
  }
  return out
}

// ── handlers ─────────────────────────────────────────────────────────────────────────────
async function handleRead(client, table, url, req, head) {
  const cols = await columnsOf(client, table)
  const params = []
  const where = whereClause(url.searchParams, params, cols)
  const prefer = preferOf(req)
  const wantLimit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : Infinity
  const offset = Number(url.searchParams.get('offset') || 0)
  const limit = Math.min(wantLimit, MAX_ROWS)
  let count = null
  if (prefer.count) {
    const r = await client.query(`select count(*)::bigint n from public.${ident(table)} ${where}`, params)
    count = Number(r.rows[0].n)
  }
  if (head) return { status: 200, rows: null, count, offset }
  const sql = `select ${selectList(url.searchParams.get('select'))} from public.${ident(table)} ${where} ${orderClause(url.searchParams.get('order'))} limit ${limit + 1} offset ${offset}`
  const r = await client.query(sql, params)
  let rows = r.rows
  if (rows.length > limit) {
    rows = rows.slice(0, limit)
    if (limit === MAX_ROWS && wantLimit > MAX_ROWS) bump(stats.capped, `GET ${table}`)
  }
  return { status: 200, rows, count, offset }
}

async function handleInsert(client, table, url, req, body) {
  const cols = await columnsOf(client, table)
  const rows = Array.isArray(body) ? body : [body]
  const prefer = preferOf(req)
  const returning = prefer.return === 'representation' ? `returning ${selectList(url.searchParams.get('select'))}` : ''
  if (!rows.length) return { status: 201, rows: [] }
  // Same rule as PostgREST: with ?columns (supabase-js sends it for arrays) every listed key is written, missing
  // ones as NULL; a single object writes only its own keys (the rest take their defaults).
  const keys = url.searchParams.get('columns')
    ? url.searchParams.get('columns').split(',').map(k => k.replace(/"/g, ''))
    : [...new Set(rows.flatMap(r => Object.keys(r)))]
  for (const k of keys) if (!cols.has(k)) throw httpError(400, `Could not find the '${k}' column of '${table}' in the schema cache`, 'PGRST204')
  const missingDefault = prefer.missing === 'default'
  let conflict = ''
  if (url.searchParams.get('on_conflict') || prefer.resolution) {
    const target = (url.searchParams.get('on_conflict') || '').split(',').map(s => s.trim()).filter(Boolean)
    const tgt = target.length ? `(${target.map(ident).join(', ')})` : ''
    if (prefer.resolution === 'ignore-duplicates') conflict = `on conflict ${tgt} do nothing`
    else if (prefer.resolution === 'merge-duplicates') {
      const upd = keys.filter(k => !target.includes(k))
      conflict = upd.length ? `on conflict ${tgt} do update set ${upd.map(k => `${ident(k)} = excluded.${ident(k)}`).join(', ')}` : `on conflict ${tgt} do nothing`
    }
  }
  // Like PostgREST: the body goes in as ONE json parameter (json_populate_recordset), so a 20,000-row insert works.
  const sql = `insert into public.${ident(table)} (${keys.map(ident).join(', ')})
    select ${keys.map(ident).join(', ')} from json_populate_recordset(null::public.${ident(table)}, $1::json) ${conflict} ${returning}`
  const params = [JSON.stringify(rows)]
  const r = await client.query(sql, params)
  return { status: 201, rows: returning ? r.rows : null }
}

async function handleUpdate(client, table, url, req, body) {
  const cols = await columnsOf(client, table)
  const prefer = preferOf(req)
  const params = []
  const sets = Object.entries(body || {}).map(([k, v]) => {
    if (!cols.has(k)) throw httpError(400, `Could not find the '${k}' column of '${table}' in the schema cache`, 'PGRST204')
    const meta = cols.get(k)
    params.push(v !== null && typeof v === 'object' && meta.data_type !== 'ARRAY' ? JSON.stringify(v) : v)
    return `${ident(k)} = $${params.length}`
  })
  if (!sets.length) return { status: 204, rows: null }
  const where = whereClause(url.searchParams, params, cols)
  const returning = prefer.return === 'representation' ? `returning ${selectList(url.searchParams.get('select'))}` : ''
  const r = await client.query(`update public.${ident(table)} set ${sets.join(', ')} ${where} ${returning}`, params)
  return { status: returning ? 200 : 204, rows: returning ? r.rows : null }
}

async function handleDelete(client, table, url, req) {
  const cols = await columnsOf(client, table)
  const prefer = preferOf(req)
  const params = []
  const where = whereClause(url.searchParams, params, cols)
  const returning = prefer.return === 'representation' ? `returning ${selectList(url.searchParams.get('select'))}` : ''
  const r = await client.query(`delete from public.${ident(table)} ${where} ${returning}`, params)
  return { status: returning ? 200 : 204, rows: returning ? r.rows : null }
}

const fnCache = new Map()
async function handleRpc(client, fn, body) {
  let meta = fnCache.get(fn)
  if (!meta) {
    const { rows } = await client.query(`select proretset, prorettype::regtype::text rt, (select typtype from pg_type where oid=prorettype) tt
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and proname=$1 limit 1`, [fn])
    if (!rows.length) throw httpError(404, `Could not find the function public.${fn} in the schema cache`, 'PGRST202')
    meta = rows[0]; fnCache.set(fn, meta)
  }
  const args = Object.entries(body || {})
  const params = args.map(([, v]) => (v !== null && typeof v === 'object' && !Array.isArray(v)) ? JSON.stringify(v) : v)
  const named = args.map(([k], i) => `${ident(k)} => $${i + 1}`).join(', ')
  if (meta.proretset || meta.tt === 'c') {
    const r = await client.query(`select * from public.${ident(fn)}(${named})`, params)
    return { status: 200, rows: meta.proretset ? r.rows.slice(0, MAX_ROWS) : (r.rows[0] ?? null), raw: true }
  }
  const r = await client.query(`select public.${ident(fn)}(${named}) as r`, params)
  return { status: 200, rows: r.rows[0]?.r ?? null, raw: true }
}

const server = http.createServer(async (req, res) => {
  const fullUrl = req.url
  if (fullUrl === '/__stats') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(stats)); return }
  if (fullUrl === '/__reset') { for (const k of Object.keys(stats)) stats[k] = typeof stats[k] === 'number' ? 0 : {}; colCache.clear(); fnCache.clear(); res.end('ok'); return }
  stats.requests++
  stats.maxUrl = Math.max(stats.maxUrl, fullUrl.length)
  // Egress (bytes sent back), the free-tier quota that ran out before: counted per request key.
  const realEnd = res.end.bind(res)
  res.end = (chunk, ...rest) => {
    const n = chunk ? Buffer.byteLength(chunk) : 0
    stats.egressBytes += n
    bump(stats.egressByKey, `${req.method} ${fullUrl.split('?')[0].replace(/^\/rest\/v1\//, '')}`, n)
    return realEnd(chunk, ...rest)
  }
  const send = (status, payload, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(payload === undefined || payload === null ? '' : JSON.stringify(payload))
  }
  if (fullUrl.length > URL_LIMIT) {
    stats.urlRefused++
    bump(stats.errors, `414 ${req.method} ${fullUrl.split('?')[0]}`)
    send(414, { message: `Request-URI Too Large (${fullUrl.length} chars)`, code: '414' }); return
  }
  const url = new URL(fullUrl, 'http://x')
  const m = url.pathname.match(/^\/rest\/v1\/(rpc\/)?([A-Za-z0-9_]+)$/)
  if (!m) { send(404, { message: 'not found' }); return }
  const key = `${req.method} ${m[1] ? 'rpc:' : ''}${m[2]}`
  bump(stats.byKey, key)
  let raw = ''
  for await (const chunk of req) raw += chunk
  let body = null
  try { body = raw ? JSON.parse(raw) : null } catch { send(400, { message: 'bad json' }); return }
  if (LATENCY_MS) await new Promise(r => setTimeout(r, LATENCY_MS))
  const isService = /service/.test(String(req.headers['apikey'] || ''))
  const client = await pool.connect()
  try {
    await client.query('begin')
    if (!isService) await client.query(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`)
    let out
    if (m[1]) out = await handleRpc(client, m[2], body)
    else if (req.method === 'GET' || req.method === 'HEAD') out = await handleRead(client, m[2], url, req, req.method === 'HEAD')
    else if (req.method === 'POST') out = await handleInsert(client, m[2], url, req, body)
    else if (req.method === 'PATCH') out = await handleUpdate(client, m[2], url, req, body)
    else if (req.method === 'DELETE') out = await handleDelete(client, m[2], url, req)
    else throw httpError(405, 'method not allowed')
    await client.query('commit')
    const headers = {}
    if (out.count !== undefined && out.count !== null) {
      const n = out.rows?.length ?? 0
      headers['content-range'] = `${out.offset ?? 0}-${(out.offset ?? 0) + Math.max(n - 1, 0)}/${out.count}`
    }
    const accept = String(req.headers['accept'] || '')
    if (out.raw) { send(200, out.rows, headers); return }
    if (accept.includes('vnd.pgrst.object+json') && out.rows) {
      if (out.rows.length !== 1) { send(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${out.rows.length} rows` }); return }
      send(out.status === 201 ? 201 : 200, out.rows[0], headers); return
    }
    if (out.rows === null) { res.writeHead(out.status === 201 ? 201 : (req.method === 'HEAD' ? 200 : 204), headers); res.end(); return }
    send(out.status, out.rows, headers)
  } catch (e) {
    await client.query('rollback').catch(() => {})
    const status = e.status || (e.code === '57014' ? 500 : 400)
    bump(stats.errors, `${status} ${key}: ${String(e.message).slice(0, 120)}`)
    send(status, { code: e.code ?? 'EMU', message: e.message, details: e.detail ?? null, hint: e.hint ?? null })
  } finally {
    client.release()
  }
})

server.listen(PORT, () => console.log(`PostgREST emulator on :${PORT} (max rows ${MAX_ROWS}, url limit ${URL_LIMIT})`))
