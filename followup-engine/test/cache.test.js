import test from 'node:test'
import assert from 'node:assert/strict'
const { cached, invalidate } = await import('../src/lib/cache.js')

test('one read per TTL, concurrent misses share it, a new client starts empty, failures are not cached', async () => {
  const client = {}
  let loads = 0
  const load = async () => { loads++; return { cap: 100 } }
  const [a, b] = await Promise.all([cached(client, 'biz:1', 30_000, load), cached(client, 'biz:1', 30_000, load)])
  assert.deepEqual([a, b, loads], [{ cap: 100 }, { cap: 100 }, 1])
  await cached(client, 'biz:1', 30_000, load)
  assert.equal(loads, 1)
  invalidate(client, 'biz:1')
  await cached(client, 'biz:1', 30_000, load)
  assert.equal(loads, 2)
  await cached({}, 'biz:1', 30_000, load)
  assert.equal(loads, 3, 'another client has its own cache')
  await assert.rejects(cached(client, 'x', 30_000, async () => { throw new Error('down') }))
  assert.equal(await cached(client, 'x', 30_000, async () => 'ok'), 'ok')
})
