import { createClient } from '@supabase/supabase-js'
const url = process.env.SIM_SUPABASE_URL || 'http://127.0.0.1:54321'
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(url)) throw new Error('dashboard shim refuses a non-local target')
export const supabase = createClient(url, 'sim-anon-key', { auth: { persistSession: false } })
