// A small read-through cache for data that rarely changes (business settings, prices, persona packs).
//
// Why: at 50 busy numbers these reads were ~180k of ~460k Supabase requests a day, for values that change a few times
// a month. Contacts, conversations, queue rows and campaign status are NOT cached: they change from outside the engine
// (a reply, an opt-out, a pause) and a stale copy could send to someone who just said stop.
//
// Entries are kept per Supabase client (a WeakMap), so tests that build a new fake client never see old values.
// Concurrent misses for the same key share one request. Nothing is ever written through this cache.
const stores = new WeakMap()

function storeFor(client) {
  const key = client && (typeof client === 'object' || typeof client === 'function') ? client : stores
  let store = stores.get(key)
  if (!store) { store = new Map(); stores.set(key, store) }
  return store
}

export async function cached(client, key, ttlMs, load) {
  const store = storeFor(client)
  const hit = store.get(key)
  const now = Date.now()
  if (hit && (hit.pending || now - hit.at < ttlMs)) return hit.pending ?? hit.value
  const pending = Promise.resolve().then(load)
  store.set(key, { pending, at: now })
  try {
    const value = await pending
    store.set(key, { value, at: Date.now() })
    return value
  } catch (e) {
    store.delete(key)   // never cache a failure
    throw e
  }
}

// Drop entries whose key starts with prefix (or everything), e.g. after a realtime change to a business row.
export function invalidate(client, prefix = '') {
  const store = storeFor(client)
  for (const k of [...store.keys()]) if (k.startsWith(prefix)) store.delete(k)
}

export function peek(client, key) {
  return storeFor(client).get(key)
}
