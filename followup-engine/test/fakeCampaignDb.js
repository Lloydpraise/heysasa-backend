// Shared by the campaign scheduler tests.
// In-memory stand-in for the supabase-js query builder (select/in/eq/or/update/insert/rpc), counting every request.
export function fakeDb(tables) {
  const requests = []
  const from = (name) => {
    const q = { name, op: 'select', filters: [], payload: null, limit: null }
    const run = () => {
      requests.push({ table: name, op: q.op, payload: q.payload, filters: q.filters })
      const rows = tables[name] ?? (tables[name] = [])
      const match = (r) => q.filters.every(([t, c, v]) => (t === 'in' ? v.includes(r[c]) : t === 'lte' ? (r[c] != null && r[c] <= v) : t === 'isnull' ? r[c] == null : t === 'neq' ? r[c] !== v : r[c] === v))
      if (q.op === 'select') return { data: rows.filter(match).slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 1000)), error: null }
      if (q.op === 'update') { const hit = rows.filter(match); hit.forEach(r => Object.assign(r, q.payload)); return { data: hit, error: null } }
      if (q.op === 'insert') {
        const list = Array.isArray(q.payload) ? q.payload : [q.payload]
        if (q.failIf?.(list)) return { data: null, error: { message: 'insert rejected', code: '23505' } }
        list.forEach((r, i) => rows.push({ id: `q${rows.length + i}`, ...r }))
        return { data: null, error: null }
      }
      return { data: null, error: null }
    }
    const b = {
      select() { return b }, limit(n) { q.limit = n; return b }, or() { return b }, order() { return b },
      range(from, to) { q.limit = to - from + 1; q.offset = from; return b },
      lte(c, v) { q.filters.push(['lte', c, v]); return b },
      is(c) { q.filters.push(['isnull', c]); return b },
      in(c, v) { q.filters.push(['in', c, v]); return b },
      eq(c, v) { q.filters.push(['eq', c, v]); return b },
      neq(c, v) { q.filters.push(['neq', c, v]); return b },
      not() { return b },
      update(p) { q.op = 'update'; q.payload = p; return b },
      insert(p) { q.op = 'insert'; q.payload = p; q.failIf = tables.__failInsert; return b },
      then(res, rej) { return Promise.resolve(run()).then(res, rej) },
    }
    return b
  }
  return { requests, from, rpc: async (fn, args) => { requests.push({ rpc: fn, args }); return { data: tables.__rpc?.[fn]?.(args) ?? null, error: null } } }
}

