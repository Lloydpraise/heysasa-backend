// How many times one follow-up may ask OpenAI before it is dropped.
//
// Every try that reaches OpenAI may be paid for, so a follow-up the AI keeps failing on gets MAX_AI_TRIES tries in
// all (spaced out), then it is skipped as 'ai_failed' and logged once. A provider outage is different: the outage
// breaker in openAiGate.js stops every call, and a follow-up that could not even try is put back without using up a
// try ('ai_paused'), so an hour of OpenAI being down does not burn every queued follow-up.
// The count lives in skip_reason ('ai_unavailable#2'), so it survives restarts with no new column.
import { isOpenAIPaused, openAIPausedForMs } from './openAiGate.js'

export const MAX_AI_TRIES = 3
const RETRY_DELAYS_MS = [10 * 60_000, 30 * 60_000]
const PAUSED_RETRY_MS = 10 * 60_000

export function aiTriesSoFar(skipReason) {
  const m = /^ai_unavailable(?:#(\d+))?$/.exec(String(skipReason ?? ''))
  if (!m) return 0
  return m[1] ? Number(m[1]) : 1
}

// -> { action: 'pause' | 'retry' | 'give_up', reason, retryInMs }
export function decideAiRetry(skipReason, { paused = isOpenAIPaused() } = {}) {
  if (paused) return { action: 'pause', reason: 'ai_paused', retryInMs: Math.max(openAIPausedForMs(), PAUSED_RETRY_MS) }
  const tries = aiTriesSoFar(skipReason) + 1
  if (tries >= MAX_AI_TRIES) return { action: 'give_up', reason: 'ai_failed', retryInMs: null, tries }
  return { action: 'retry', reason: `ai_unavailable#${tries}`, retryInMs: RETRY_DELAYS_MS[tries - 1], tries }
}
