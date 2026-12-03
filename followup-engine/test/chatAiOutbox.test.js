import test from 'node:test'
import assert from 'node:assert/strict'

process.env.SUPABASE_URL ??= 'http://localhost'
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test'
const { processChatAiOutbox, typingDelayMs, resetChatAiLaneState } = await import('../src/sender-baileys/chatAiOutbox.js')

// In-memory stand-in for the parts of the Supabase client the outbox worker uses.
function fakeSupabase(state) {
  return {
    from(table) {
      const q = { filters: [], op: 'select', payload: null, head: false, limitN: null, single: false, returning: false, orders: [] }
      const rows = () => state[table].filter(r => q.filters.every(f => f(r)))
      const api = {
        select(_cols, opts) { if (q.op === 'update') q.returning = true; q.head = !!opts?.head; return api },
        eq(col, val) { q.filters.push(r => r[col] === val); return api },
        in(col, vals) { q.filters.push(r => vals.includes(r[col])); return api },
        lte(col, val) { q.filters.push(r => r[col] != null && r[col] <= val); return api },
        gte(col, val) { q.filters.push(r => r[col] != null && r[col] >= val); return api },
        order(col) { q.orders.push(col); return api },
        limit(n) { q.limitN = n; return api },
        maybeSingle() { q.single = true; return api },
        update(payload) { q.op = 'update'; q.payload = payload; return api },
        upsert(payload, opts) { q.op = 'upsert'; q.payload = payload; q.onConflict = opts?.onConflict; return api },
        then(resolve) {
          if (q.op === 'update') { const hit = rows(); hit.forEach(r => Object.assign(r, q.payload)); return resolve({ data: q.single ? (hit[0] ?? null) : hit, error: null }) }
          if (q.op === 'upsert') {
            const i = state[table].findIndex(r => r[q.onConflict] === q.payload[q.onConflict])
            if (i >= 0) Object.assign(state[table][i], q.payload); else state[table].push({ ...q.payload })
            return resolve({ data: null, error: null })
          }
          let out = rows()
          for (const col of [...q.orders].reverse()) out = [...out].sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0))
          if (q.head) return resolve({ count: out.length, error: null })
          if (q.limitN) out = out.slice(0, q.limitN)
          return resolve({ data: q.single ? (out[0] ?? null) : out, error: null })
        },
      }
      return api
    },
  }
}

const T0 = Date.parse('2026-10-04T10:00:00Z')
const item = (over = {}) => ({ id: 'o1', business_id: 'b1', conversation_id: 'c1', contact_id: 7, seq: 0, kind: 'text', text: 'Hello', media: null, status: 'queued', attempts: 0, created_at: '2026-10-04T09:59:59Z', ...over })
const contact = { id: 7, business_id: 'b1', phone: '0712345678', country_code: '254', do_not_contact: false }

function setup(items, overrides = {}) {
  resetChatAiLaneState()
  const state = { chat_ai_outbox: items, whatsapp_sessions: [{ business_id: 'b1', status: 'connected', instance_name: 'heysasa_b1', updated_at: '2026-10-04T09:00:00Z' }], messages: [], follow_up_queue: [] }
  const sends = []
  const sleeps = []
  let clock = T0
  const deps = {
    supabase: fakeSupabase(state),
    getContact: async () => contact,
    send: async (instance, number, content) => { sends.push({ instance, number, content }); return { ok: true, messageId: `W${sends.length}` } },
    now: () => clock, rand: () => 0,
    sleep: async (ms) => { sleeps.push(ms); clock += ms },
    ...overrides,
  }
  return { state, sends, sleeps, deps, advance: (ms) => { clock += ms } }
}

test('a queued reply is sent through the same Evolution sender, saved as chat_ai, and the outbox row is marked sent', async () => {
  const { state, sends, deps } = setup([item()])
  const r = await processChatAiOutbox(deps)
  assert.equal(r.sent, 1)
  assert.deepEqual([sends[0].instance, sends[0].number], ['heysasa_b1', '254712345678'])
  assert.equal(sends[0].content.text, 'Hello')
  assert.ok(sends[0].content.delay >= 400, 'typing time is set')
  assert.deepEqual([state.chat_ai_outbox[0].status, state.chat_ai_outbox[0].whatsapp_message_id], ['sent', 'W1'])
  assert.deepEqual([state.messages[0].agent_role, state.messages[0].role, state.messages[0].direction, state.messages[0].whatsapp_message_id], ['chat_ai', 'ai', 'out', 'W1'])
})

test('a product photo goes out as an image with its caption', async () => {
  const { sends, deps, state } = setup([item({ kind: 'image', text: null, media: { type: 'image', url: 'https://img.test/a.jpg', caption: 'Set\nKES 3,500' } })])
  await processChatAiOutbox(deps)
  assert.deepEqual(sends[0].content.media, { type: 'image', url: 'https://img.test/a.jpg', caption: 'Set\nKES 3,500', mime_type: undefined, file_name: undefined })
  assert.equal(state.messages[0].type, 'image')
  assert.equal(state.messages[0].content.text, 'Set\nKES 3,500')
})

test('a chat\'s messages go out in order and close together; a different customer waits the longer gap', async () => {
  const { sends, sleeps, deps, state } = setup([
    item({ id: 'o1', seq: 0, text: 'photo caption' }),
    item({ id: 'o2', seq: 1, text: 'the reply' }),
    item({ id: 'o3', seq: 0, conversation_id: 'c2', text: 'someone else', created_at: '2026-10-04T10:00:00Z' }),
  ])
  const r = await processChatAiOutbox(deps)
  assert.equal(r.sent, 3, 'one pass sends the whole chat')
  assert.deepEqual(sends.map((x) => x.content.text), ['photo caption', 'the reply', 'someone else'])
  assert.deepEqual(sleeps, [600, 800], 'short gap inside a chat, the usual gap before another customer')
  assert.deepEqual(state.chat_ai_outbox.map((o) => o.status), ['sent', 'sent', 'sent'])
})

test('each business is its own lane: one business being slow does not hold up another', async () => {
  let releaseA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  const order = []
  const { state, deps } = setup([
    item({ id: 'a1', business_id: 'b1', contact_id: 7, conversation_id: 'ca' }),
    item({ id: 'b1x', business_id: 'b2', contact_id: 8, conversation_id: 'cb' }),
  ], {
    getContact: async (_s, id) => ({ ...contact, id, business_id: id === 7 ? 'b1' : 'b2', phone: id === 7 ? '0712345678' : '0722222222' }),
    send: async (instance) => { if (instance === 'heysasa_b1') await gateA; order.push(instance); return { ok: true, messageId: `W-${instance}` } },
  })
  state.whatsapp_sessions.push({ business_id: 'b2', status: 'connected', instance_name: 'heysasa_b2', updated_at: '2026-10-04T09:00:00Z' })
  const run = processChatAiOutbox(deps)
  for (let i = 0; i < 100 && !order.includes('heysasa_b2'); i++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(order, ['heysasa_b2'], 'business 2 was sent while business 1 was still waiting on WhatsApp')
  releaseA()
  const r = await run
  assert.deepEqual(order, ['heysasa_b2', 'heysasa_b1'])
  assert.equal(r.sent, 2)
})

test('overlapping passes never send a message twice', async () => {
  const { sends, deps, state } = setup([item({ id: 'o1', text: 'one' }), item({ id: 'o2', seq: 1, text: 'two' })])
  const [a, b] = await Promise.all([processChatAiOutbox(deps), processChatAiOutbox(deps)])
  assert.equal(sends.length, 2)
  assert.deepEqual(sends.map((x) => x.content.text).sort(), ['one', 'two'])
  assert.equal(a.sent + b.sent, 2)
  assert.deepEqual(state.chat_ai_outbox.map((o) => o.status), ['sent', 'sent'])
})

test('a photo that fails does not stop the rest of its chat, and is not retried', async () => {
  const attempted = []
  const { state, deps } = setup([
    item({ id: 'o1', seq: 0, kind: 'image', text: null, media: { type: 'image', url: 'https://img.test/bad.jpg', caption: 'A' } }),
    item({ id: 'o2', seq: 1, text: 'the reply' }),
  ], { send: async (_instance, _number, content) => { attempted.push(content.text); return attempted.length === 1 ? { ok: false, error: '400: bad media' } : { ok: true, messageId: 'W2' } } })
  const r = await processChatAiOutbox(deps)
  assert.deepEqual([r.failed, r.sent], [1, 1])
  assert.deepEqual(state.chat_ai_outbox.map((o) => [o.status, o.error ?? null]), [['failed', '400: bad media'], ['sent', null]])
  assert.deepEqual(attempted, ['A', 'the reply'], 'each message tried exactly once')
})

test('stuck "sending" rows are cleaned up at most once per 30 seconds of sender activity', async () => {
  const stuck = (id) => item({ id, status: 'sending', claimed_at: '2026-10-04T09:50:00.000Z' })
  const { state, deps, advance } = setup([stuck('o1')])
  await processChatAiOutbox(deps)
  assert.equal(state.chat_ai_outbox[0].error, 'stale_sending_claim')
  state.chat_ai_outbox.push(stuck('o2'))
  await processChatAiOutbox(deps)
  assert.equal(state.chat_ai_outbox[1].status, 'sending', 'not swept again within 30 seconds')
  advance(31_000)
  await processChatAiOutbox(deps)
  assert.equal(state.chat_ai_outbox[1].error, 'stale_sending_claim')
})

test('chat AI sends never touch the follow-up queue or the follow-up antiban timers', async () => {
  const { state, deps } = setup([item()])
  await processChatAiOutbox(deps)
  assert.deepEqual(state.follow_up_queue, [])
  const antiban = await import('../src/sender-baileys/antiban.js')
  assert.equal(antiban.checkAntiban('b1', 40).allowed, true, 'a chat AI reply does not start the follow-up gap')
})

test('the hourly ceiling is counted from the chat AI outbox alone and fails the message with a clear reason', async () => {
  const sentBefore = Array.from({ length: 150 }, (_, i) => item({ id: `s${i}`, status: 'sent', sent_at: '2026-10-04T09:30:00Z', conversation_id: `x${i}` }))
  const { state, sends, deps } = setup([...sentBefore, item({ id: 'new' })])
  const r = await processChatAiOutbox(deps)
  assert.equal(sends.length, 0)
  assert.equal(r.failed, 1)
  assert.equal(state.chat_ai_outbox.find((o) => o.id === 'new').error, 'chat_ai_hourly_limit')
})

test('failures are recorded with their reason and never retried', async () => {
  const noTarget = setup([item()], { getContact: async () => ({ ...contact, phone: null, social_id: null }) })
  await processChatAiOutbox(noTarget.deps)
  assert.equal(noTarget.state.chat_ai_outbox[0].error, 'no_send_target')

  const optedOut = setup([item()], { getContact: async () => ({ ...contact, do_not_contact: true }) })
  await processChatAiOutbox(optedOut.deps)
  assert.equal(optedOut.state.chat_ai_outbox[0].error, 'do_not_contact')

  const offline = setup([item()])
  offline.state.whatsapp_sessions[0].status = 'disconnected'
  await processChatAiOutbox(offline.deps)
  assert.equal(offline.state.chat_ai_outbox[0].error, 'whatsapp_not_connected')

  const rejected = setup([item()], { send: async () => ({ ok: false, error: '400: bad number' }) })
  await processChatAiOutbox(rejected.deps)
  assert.deepEqual([rejected.state.chat_ai_outbox[0].status, rejected.state.chat_ai_outbox[0].error], ['failed', '400: bad number'])
  rejected.advance(60_000)
  const again = await processChatAiOutbox(rejected.deps)
  assert.equal(again.sent + again.failed, 0, 'a failed message is not picked up again')
})

test('a message the brain already cancelled is not sent, and a stuck "sending" row is failed, not re-sent', async () => {
  const cancelled = setup([item({ status: 'failed', error: 'timed_out_waiting_for_sender' })])
  const r = await processChatAiOutbox(cancelled.deps)
  assert.equal(cancelled.sends.length + r.sent, 0)

  const stuck = setup([item({ status: 'sending', claimed_at: '2026-10-04T09:50:00.000Z' })])
  await processChatAiOutbox(stuck.deps)
  assert.deepEqual([stuck.state.chat_ai_outbox[0].status, stuck.state.chat_ai_outbox[0].error, stuck.sends.length], ['failed', 'stale_sending_claim', 0])
})

test('typing time grows with the message length and never exceeds five seconds', () => {
  assert.ok(typingDelayMs('ok', () => 0) < typingDelayMs('x'.repeat(120), () => 0))
  assert.equal(typingDelayMs('x'.repeat(5000), () => 1), 1900)
  assert.ok(typingDelayMs('x'.repeat(5000), () => 1) <= 2000, 'typing never holds a reply back for more than 2 seconds')
})

// Accounts (one per WhatsApp number): a row of an account goes out on the account's instance, never on another
// connected number of the business, and not at all while the account is suspended or disconnected.
function withAccounts(state, accounts, canOperate = () => true) {
  const { _resetAccountsForTests } = accountsLib
  _resetAccountsForTests()
  state.accounts = accounts
  const db = fakeSupabase(state)
  db.rpc = async (fn, args) => ({ data: fn === 'account_can_operate' ? canOperate(args.p_account_id) : null, error: null })
  return db
}
const accountsLib = await import('../src/lib/accounts.js')

test('an account row is sent from that account\'s instance', async () => {
  const { state, sends, deps } = setup([item({ account_id: 'a2' })])
  state.whatsapp_sessions.push({ business_id: 'b1', account_id: 'a2', status: 'connected', instance_name: 'second_number', updated_at: '2026-10-04T08:00:00Z' })
  deps.supabase = withAccounts(state, [{ id: 'a2', business_id: 'b1', status: 'connected', instance_name: 'second_number', subscription_status: 'active' }])
  const r = await processChatAiOutbox(deps)
  assert.equal(r.sent, 1)
  assert.equal(sends[0].instance, 'second_number')
  assert.equal(state.messages[0].account_id, 'a2')
})

test('a suspended or disconnected account sends nothing', async () => {
  const s1 = setup([item({ account_id: 'a2' })])
  s1.deps.supabase = withAccounts(s1.state, [{ id: 'a2', business_id: 'b1', status: 'connected', instance_name: 'second_number', subscription_status: 'suspended' }], () => false)
  await processChatAiOutbox(s1.deps)
  assert.equal(s1.sends.length, 0)
  assert.equal(s1.state.chat_ai_outbox[0].error, 'account_suspended')
  const s2 = setup([item({ account_id: 'a2' })])
  s2.deps.supabase = withAccounts(s2.state, [{ id: 'a2', business_id: 'b1', status: 'disconnected', instance_name: 'second_number', subscription_status: 'active' }])
  await processChatAiOutbox(s2.deps)
  assert.equal(s2.sends.length, 0)
  assert.equal(s2.state.chat_ai_outbox[0].error, 'whatsapp_not_connected')
})

// ── Send retries: the AI writes once, only the send is retried, and only when it cannot have reached the customer ──
test('a 5xx from Evolution is retried up to 5 sends in all, then failed and reported once', async () => {
  const alerts = []
  let calls = 0
  const { state, deps } = setup([item({ id: 'o1' })], {
    send: async () => { calls++; return { ok: false, error: '500: Internal Server Error' } },
    alert: (it, reason) => alerts.push([it.id, reason]),
  })
  const r = await processChatAiOutbox(deps)
  assert.equal(calls, 5)
  assert.equal(r.failed, 1)
  assert.equal(state.chat_ai_outbox[0].status, 'failed')
  assert.equal(state.chat_ai_outbox[0].attempts, 5)
  assert.deepEqual(alerts, [['o1', '500: Internal Server Error']])
})

test('a blip that clears on the 3rd try sends once, with no alert', async () => {
  const alerts = []
  let calls = 0
  const { state, deps } = setup([item({ id: 'o1' })], {
    send: async () => { calls++; return calls < 3 ? { ok: false, error: 'fetch failed' } : { ok: true, messageId: 'W1' } },
    alert: (...a) => alerts.push(a),
  })
  const r = await processChatAiOutbox(deps)
  assert.deepEqual([calls, r.sent, alerts.length], [3, 1, 0])
  assert.equal(state.chat_ai_outbox[0].status, 'sent')
})

test('a timeout or a WhatsApp rate limit is never retried (double message / ban risk)', async () => {
  for (const error of ['The operation was aborted due to timeout', '429: rate-overlimit']) {
    let calls = 0
    const { deps } = setup([item({ id: 'o1' })], { send: async () => { calls++; return { ok: false, error } }, alert: () => {} })
    await processChatAiOutbox(deps)
    assert.equal(calls, 1, error)
  }
})

test('when a number keeps failing, the next replies fail fast instead of knocking 5 times each', async () => {
  const alerts = []
  let calls = 0
  const items = Array.from({ length: 20 }, (_, i) => item({ id: `o${i}`, conversation_id: `c${i}`, created_at: `2026-10-04T09:59:${String(10 + i).padStart(2, '0')}Z` }))
  const { state, deps } = setup(items, { send: async () => { calls++; return { ok: false, error: '503: Service Unavailable' } }, alert: (it, reason) => alerts.push(reason) })
  const r = await processChatAiOutbox(deps)
  assert.equal(r.failed, 20)
  assert.equal(calls, 5, 'only the first reply knocked; the lane then paused')
  assert.ok(state.chat_ai_outbox.slice(1).every((o) => o.error === 'whatsapp_unavailable'))
  assert.equal(alerts.length, 1, 'whatsapp_unavailable fast-fails do not open more incidents')
})
