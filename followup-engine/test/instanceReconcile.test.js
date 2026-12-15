import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcileConnectedSessions, _resetInstanceHealthForTests } from '../src/lib/instanceHealth.js'

// Tiny stand-in for the two supabase calls the sweep makes.
function fakeDb(rows) {
  return {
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
          if (row) Object.assign(row, patch)
          return resolve({ data: row ? [{ id: row.id }] : [], error: null })
        },
      }
      return q
    },
  }
}

const MIN = 60_000
const T0 = 10_000_000

test('a number Evolution no longer has is disconnected only after a second look 1 minute later', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b1', instance_name: 'gone', status: 'connected' },
                { id: 'c', business_id: 'b2', instance_name: 'live', status: 'connected' }]
  const db = fakeDb(rows)
  const readState = async (i) => (i === 'gone' ? 'missing' : 'open')
  assert.equal(await reconcileConnectedSessions(db, { now: T0, readState }), 0, 'first sweep only suspects')
  assert.equal(rows[0].status, 'connected')
  assert.equal(await reconcileConnectedSessions(db, { now: T0 + 30_000, readState }), 0, 'not yet a minute')
  assert.equal(await reconcileConnectedSessions(db, { now: T0 + MIN, readState }), 1)
  assert.equal(rows[0].status, 'disconnected')
  assert.equal(rows[1].status, 'connected')
})

test('a blip (internet down, then back) never disconnects: the recheck clears the suspect', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b', instance_name: 'x', status: 'connected' }]
  const db = fakeDb(rows)
  await reconcileConnectedSessions(db, { now: T0, readState: async () => 'close' })
  await reconcileConnectedSessions(db, { now: T0 + MIN, readState: async () => 'open' })
  assert.equal(rows[0].status, 'connected')
  // and the next sweep starts from scratch
  await reconcileConnectedSessions(db, { now: T0 + 11 * MIN, readState: async () => 'close' })
  assert.equal(rows[0].status, 'connected', 'one bad answer is never enough')
})

test('Evolution unreachable (unknown) never disconnects anything, and sweeps are 10 minutes apart', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b', instance_name: 'x', status: 'connected' }]
  const db = fakeDb(rows)
  let calls = 0
  const readState = async () => { calls += 1; return 'unknown' }
  await reconcileConnectedSessions(db, { now: T0, readState })
  await reconcileConnectedSessions(db, { now: T0 + 5 * MIN, readState })
  assert.equal(calls, 1, 'second call inside 10 minutes is skipped')
  for (let i = 1; i <= 5; i++) await reconcileConnectedSessions(db, { now: T0 + i * 11 * MIN, readState })
  assert.equal(rows[0].status, 'connected')
})

test('gone on the sweep but unreachable on the recheck: left alone', async () => {
  _resetInstanceHealthForTests()
  const rows = [{ id: 'a', business_id: 'b', instance_name: 'x', status: 'connected' }]
  const db = fakeDb(rows)
  await reconcileConnectedSessions(db, { now: T0, readState: async () => 'missing' })
  await reconcileConnectedSessions(db, { now: T0 + MIN, readState: async () => 'unknown' })
  assert.equal(rows[0].status, 'connected')
})
