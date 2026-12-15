import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileConnectedSessions, _resetInstanceHealthForTests } from '../src/lib/instanceHealth.js'

// Tiny stand-in for the two supabase calls the sweep makes.
function fakeDb(rows) {
  const updates = []
  const db = {
    from: () => {
      let mode = 'select'; let patch = null; const filters = {}
      const q = {
        select: () => q,
        update: (p) => { mode = 'update'; patch = p; return q },
        eq: (k, v) => { filters[k] = v; return q },
        limit: () => Promise.resolve({ data: rows.filter((r) => r.status === 'connected'), error: null }),
        then: (resolve) => {
          if (mode !== 'update') return resolve({ data: [], error: null })
          const row = rows.find((r) => r.id === filters.id && r.status === filters.status)
          if (row) { Object.assign(row, patch); updates.push(row.id) }
          return resolve({ data: row ? [{ id: row.id }] : [], error: null })
        },
      }
      return q
    },
  }
  return { db, updates }
}

const MIN = 60_000

test('an instance Evolution no longer has is marked disconnected on the first sweep', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b1', instance_name: 'gone', status: 'connected' },
                { id: 'c', business_id: 'b2', instance_name: 'live', status: 'connected' }]
  const { db } = fakeDb(rows)
  const n = await reconcileConnectedSessions(db, { now: 1_000_000, readState: async (i) => (i === 'gone' ? 'missing' : 'open') })
  assert.equal(n, 1)
  assert.equal(rows[0].status, 'disconnected')
  assert.equal(rows[1].status, 'connected')
})

test("'close' needs two sweeps in a row; a reconnect in between resets it", async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b', instance_name: 'x', status: 'connected' }]
  const { db } = fakeDb(rows)
  const states = ['close', 'open', 'close', 'close']
  let t = 1_000_000
  for (const s of states) { await reconcileConnectedSessions(db, { now: t, readState: async () => s }); t += 11 * MIN }
  assert.equal(rows[0].status, 'disconnected', 'two closes in a row')
  _resetInstanceHealthForTests()
  rows[0].status = 'connected'
  t = 1_000_000
  for (const s of ['close', 'open', 'close']) { await reconcileConnectedSessions(db, { now: t, readState: async () => s }); t += 11 * MIN }
  assert.equal(rows[0].status, 'connected', 'never two in a row')
})

test('Evolution down (unknown) never disconnects anything, and sweeps are 10 minutes apart', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b', instance_name: 'x', status: 'connected' }]
  const { db } = fakeDb(rows)
  let calls = 0
  const readState = async () => { calls += 1; return 'unknown' }
  await reconcileConnectedSessions(db, { now: 1_000_000, readState })
  await reconcileConnectedSessions(db, { now: 1_000_000 + 5 * MIN, readState })
  assert.equal(calls, 1, 'second call inside 10 minutes is skipped')
  for (let i = 1; i <= 5; i++) await reconcileConnectedSessions(db, { now: 1_000_000 + i * 11 * MIN, readState })
  assert.equal(rows[0].status, 'connected')
})
