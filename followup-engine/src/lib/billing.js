import { DEFAULT_MIN_CHARGE, DEFAULT_MAX_CHARGE } from '../config.js'
import { getBillingConfig, getStageWeight } from './db.js'
import { cached, invalidate, peek } from './cache.js'

// HeySasa's own business (business_type = 'heysasa') sends the waitlist
// messages. It must never be charged, never be blocked for "no balance", and
// above all must never have its follow-ups switched off by flagInsufficientFunds.
// Cached for a minute so this costs one lookup per business per minute.
const freeCache = new Map()
async function isFreeBusiness(s, businessId) {
  const hit = freeCache.get(businessId)
  if (hit && Date.now() - hit.at < 60_000) return hit.free
  const { data } = await s.from('businesses').select('business_type').eq('business_id', businessId).maybeSingle()
  const free = data?.business_type === 'heysasa'
  freeCache.set(businessId, { free, at: Date.now() })
  return free
}

// ── Pricing model ───────────────────────────────────────────────────────────
//   AI runs : USD, (OpenAI cost) x runner multiplier -> bill_ai_usage()   (prices in billing_prices / ai_model_prices)
//   Sends   : KES, send_price_kes per message         -> bill_send()
// Both are single atomic SQL functions, so every process bills identically.
// The main backend has the same AI wrapper in src/services/aiBilling.js.

// Prices are edited by hand in the admin settings: cached 5 minutes.
const PRICE_TTL_MS = 5 * 60_000
export async function getSendPriceKes(s) {
  return cached(s, 'price:send_price_kes', PRICE_TTL_MS, () => loadSendPriceKes(s))
}
async function loadSendPriceKes(s) {
  try {
    const { data } = await s.from('billing_prices').select('value').eq('key', 'send_price_kes').single()
    return data ? Number(data.value) : 0.5
  } catch { return 0.5 }
}

export async function getUsdKesRate(s) {
  return cached(s, 'price:usd_kes_rate', PRICE_TTL_MS, () => loadUsdKesRate(s))
}
async function loadUsdKesRate(s) {
  try {
    const { data } = await s.from('billing_prices').select('value').eq('key', 'usd_kes_rate').single()
    const v = data ? Number(data.value) : 0
    return v > 0 ? v : 129.2
  } catch { return 129.2 }
}

// Wallets (see ACCOUNTS.md "Billing"): an account on billing_mode 'separate' spends from its own
// account_balances row; every other account (and work without an account) spends from business_balances.
// One wallet pays for both AI (USD) and sends (KES, converted at usd_kes_rate). Every charge passes
// p_account_id, so the business sees each account's spend either way.
const walletCache = new Map()
export async function accountWalletIsSeparate(s, accountId) {
  if (!accountId) return false
  const hit = walletCache.get(accountId)
  if (hit && Date.now() - hit.at < 60_000) return hit.separate
  const { data } = await s.from('accounts').select('billing_mode').eq('id', accountId).maybeSingle()
  const separate = data?.billing_mode === 'separate'
  walletCache.set(accountId, { separate, at: Date.now() })
  return separate
}

// The balance (USD) of the wallet this work spends from, or null when there is no wallet row.
export async function walletBalance(s, businessId, accountId = null) {
  const separate = await accountWalletIsSeparate(s, accountId)
  const { data } = separate
    ? await s.from('account_balances').select('balance_usd').eq('account_id', accountId).maybeSingle()
    : await s.from('business_balances').select('balance_usd').eq('business_id', businessId).maybeSingle()
  return data ? Number(data.balance_usd) : null
}

// Can this business (or account, on separate billing) pay for one more send?
// The balance only goes down between top-ups, and bill_send is the real (atomic) charge. So a wallet that had well
// over COMFORT_SENDS sends' worth of credit a few seconds ago is not re-read for every message; a low wallet always is.
const BALANCE_TTL_MS = 30_000
const COMFORT_SENDS = 50
export async function checkSendBalance(s, businessId, accountId = null) {
  if (await isFreeBusiness(s, businessId)) return true
  const [price, rate] = await Promise.all([getSendPriceKes(s), getUsdKesRate(s)])
  const perSend = price / rate
  const balance = await comfortableBalance(s, businessId, accountId, perSend * COMFORT_SENDS)
  return balance !== null && balance >= perSend
}

async function comfortableBalance(s, businessId, accountId, comfort) {
  const key = `bal:${businessId}|${accountId ?? '-'}`
  const hit = peek(s, key)
  if (hit && !hit.pending && Date.now() - hit.at < BALANCE_TTL_MS && hit.value !== null && hit.value >= comfort) return hit.value
  invalidate(s, key)   // low, stale or unknown: read it live (and keep that reading for the next caller)
  return cached(s, key, BALANCE_TTL_MS, () => walletBalance(s, businessId, accountId))
}

// Can this business (or account) pay for AI? Any positive balance; the exact cost is only known after the call.
export async function checkAiBalance(s, businessId, accountId = null) {
  if (await isFreeBusiness(s, businessId)) return true
  // Any positive balance pays for AI: a wallet with comfortably more than that a few seconds ago is not re-read.
  const balance = await comfortableBalance(s, businessId, accountId, 1)
  return balance !== null && balance > 0
}

export async function billSend(s, businessId, { count = 1, reason = 'followup_send', runner = 'followup_send', accountId = null } = {}) {
  const args = { p_business_id: businessId, p_count: count, p_reason: reason, p_runner: runner }
  if (accountId) args.p_account_id = accountId
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await s.rpc('bill_send', args)
    if (!error) return data
    if (attempt === 3) console.error(`[billing] FAILED to bill send business=${businessId} account=${accountId ?? '-'} count=${count} reason=${reason}: ${error.message}`)
    else await new Promise(r => setTimeout(r, 300 * attempt))
  }
  return null
}

export async function billAiUsage(s, { businessId, accountId = null, runner, model, promptTokens = 0, cachedTokens = 0, completionTokens = 0, runId = null }) {
  if (!businessId) {
    console.error(`[billing] AI usage with NO business_id was not billed (runner=${runner}, tokens=${promptTokens}+${completionTokens})`)
    return null
  }
  const args = {
    p_business_id: businessId, p_runner: runner, p_model: model || 'default',
    p_prompt_tokens: Math.round(promptTokens || 0), p_cached_tokens: Math.round(cachedTokens || 0),
    p_completion_tokens: Math.round(completionTokens || 0), p_run_id: runId
  }
  if (accountId) args.p_account_id = accountId
  let lastError = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { data, error } = await s.rpc('bill_ai_usage', args)
    if (!error) return data
    lastError = error
    if (attempt < 3) await new Promise(r => setTimeout(r, 400 * attempt))
  }
  console.error(`[billing] FAILED to bill AI usage business=${businessId} account=${accountId ?? '-'} runner=${runner} model=${model} prompt=${promptTokens} cached=${cachedTokens} completion=${completionTokens}: ${lastError?.message}`)
  return null
}

// Outcome (stage change) charges stay in USD; atomic via the existing deduct_balance() SQL function.
export async function deductBalance(s, businessId, amount, reason, accountId = null) {
  if (await isFreeBusiness(s, businessId)) return
  const args = { p_business_id: businessId, p_amount: amount, p_reason: reason }
  if (accountId) args.p_account_id = accountId
  const { error } = await s.rpc('deduct_balance', args)
  if (error) console.error(`[billing] deduct_balance failed business=${businessId} account=${accountId ?? '-'} reason=${reason}: ${error.message}`)
}

// Out of credit: follow-ups go off where the empty wallet is. A separate-billing account switches off only
// itself (accounts.settings override); a business wallet switches off the business default.
export async function flagInsufficientFunds(s, businessId, accountId = null) {
  if (await isFreeBusiness(s, businessId)) return
  if (await accountWalletIsSeparate(s, accountId)) {
    const { data } = await s.from('accounts').select('settings').eq('id', accountId).maybeSingle()
    const settings = data?.settings && typeof data.settings === 'object' ? data.settings : {}
    await s.from('accounts').update({ settings: { ...settings, followup_ai_enabled: false } }).eq('id', accountId)
    invalidate(s, `biz:${businessId}`)
    return
  }
  await s.from('businesses').update({ followup_ai_enabled: false }).eq('business_id', businessId)
  invalidate(s, `biz:${businessId}`)
}

export async function chargeLeadStageChange(s, businessId, contactId, fromStage, toStage, businessType, accountId = null) {
  if (await isFreeBusiness(s, businessId)) return
  const [minCharge, maxCharge] = await Promise.all([
    getBillingConfig(s, 'min_charge_usd', DEFAULT_MIN_CHARGE),
    getBillingConfig(s, 'max_charge_usd', DEFAULT_MAX_CHARGE)
  ])

  const priceRange = maxCharge - minCharge
  const fromWeight = fromStage ? await getStageWeight(s, fromStage, businessType) : 0
  const toWeight = toStage === 'won' ? 1.0 : await getStageWeight(s, toStage, businessType)
  const weightDelta = Math.max(0, toWeight - fromWeight)
  const charge = weightDelta * priceRange

  if (charge <= 0) return

  const balanceBefore = (await walletBalance(s, businessId, accountId)) ?? 0

  await deductBalance(s, businessId, charge, `stage_change:${fromStage ?? 'new'}→${toStage}`, accountId)

  await s.from('followup_billing_events').insert({
    business_id: businessId,
    ...(accountId ? { account_id: accountId } : {}),
    contact_id: contactId,
    event_type: toStage === 'won' ? 'lead_won' : 'stage_advance',
    from_stage: fromStage,
    to_stage: toStage,
    charge_usd: charge,
    balance_before: balanceBefore,
    balance_after: Math.max(0, balanceBefore - charge)
  }).then(() => {}, () => {})
}