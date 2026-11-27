// Fake Evolution API (the Baileys WhatsApp gateway) for load tests. Nothing here reaches WhatsApp.
// It accepts sends and number lookups, answers like Evolution does, and records every message so the test can check
// how many went out, from which number, and whether anybody got the same message twice.
//
// Numbers whose last digit is 0 are "not on WhatsApp" (about 10% of a typical uploaded list).
// FAIL_RATE (0..1) makes that share of sends fail with a 500, like a flaky connection.
import http from 'node:http'

const PORT = Number(process.env.PORT || 18080)
const FAIL_RATE = Number(process.env.FAIL_RATE || 0)
const LATENCY_MS = Number(process.env.LATENCY_MS || 40)

const sent = []            // { instance, number, text, at }
const lookups = []
let failures = 0

const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = raw ? JSON.parse(raw) : {}
  const json = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)) }
  const [, , kind, instance] = req.url.split('?')[0].split('/')   // /message/sendText/<instance>
  if (req.url === '/__stats') {
    const perInstance = {}
    const seen = new Map()
    let duplicates = 0
    for (const s of sent) {
      perInstance[s.instance] = (perInstance[s.instance] || 0) + 1
      const key = `${s.instance}|${s.number}|${s.text}`
      if (seen.has(key)) duplicates++
      seen.set(key, true)
    }
    return json(200, { sent: sent.length, failures, lookups: lookups.length, duplicates, perInstance })
  }
  if (req.url === '/__sent') return json(200, sent)
  if (req.url === '/__reset') { sent.length = 0; lookups.length = 0; failures = 0; return json(200, { ok: true }) }
  await new Promise(r => setTimeout(r, LATENCY_MS))
  if (req.url.startsWith('/message/')) {
    if (Math.random() < FAIL_RATE) { failures++; return json(500, { error: 'Internal Server Error', message: 'simulated' }) }
    const number = String(body.number)
    if (/0$/.test(number.replace(/@.*/, ''))) return json(400, { status: 400, error: 'Bad Request', response: { message: [{ exists: false, jid: `${number}@s.whatsapp.net`, number }] } })
    const id = `SIM${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    sent.push({ instance: decodeURIComponent(instance), number, text: body.text ?? body.caption ?? '', at: Date.now() })
    return json(201, { key: { id, remoteJid: `${number}@s.whatsapp.net`, fromMe: true }, status: 'PENDING' })
  }
  if (req.url.startsWith('/chat/whatsappNumbers/')) {
    const out = (body.numbers || []).map(n => { lookups.push(n); return { exists: !/0$/.test(String(n)), jid: `${n}@s.whatsapp.net`, number: n } })
    return json(200, out)
  }
  json(404, { error: 'not mocked', url: req.url, kind })
})
server.listen(PORT, () => console.log(`mock Evolution on :${PORT}`))
