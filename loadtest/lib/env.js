// Points every engine module at the LOCAL stand-ins. Import before any engine module.
// The keys below are dummies: the emulator only checks that a service key contains the word "service".
process.env.SUPABASE_URL = process.env.SIM_SUPABASE_URL || 'http://127.0.0.1:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sim-service-key'
process.env.SUPABASE_SERVICE_KEY = 'sim-service-key'
process.env.EVOLUTION_URL = process.env.SIM_EVOLUTION_URL || 'http://127.0.0.1:18080'
process.env.EVOLUTION_API_KEY = 'sim-evolution-key'
process.env.OPENAI_API_KEY = 'sim-no-openai'
process.env.SUPABASE_MAX_RPS = process.env.SUPABASE_MAX_RPS || '1000'   // the real 40/s budget is projected from request counts instead
process.env.DEBUG_TOKEN = ''

for (const host of [process.env.SUPABASE_URL, process.env.EVOLUTION_URL]) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(host)) throw new Error(`load test refuses a non-local target: ${host}`)
}

// The engine logs one "@@LOG {json}" line per event. Count them instead of printing thousands of lines.
export const logCounts = {}
export const logSamples = []
const realLog = console.log
console.log = (...args) => {
  const line = String(args[0] ?? '')
  if (line.startsWith('@@LOG ')) {
    try {
      const row = JSON.parse(line.slice(6))
      const key = `${row.level} ${row.event}`
      logCounts[key] = (logCounts[key] || 0) + 1
      if ((row.level === 'error' || row.level === 'warn') && logSamples.length < 400) logSamples.push(`${row.event}: ${row.message}`)
    } catch { /* not json */ }
    return
  }
  realLog(...args)
}
export const print = realLog
