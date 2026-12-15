// One place that decides which OpenAI model a job uses and which request fields that model accepts.
//
// OpenAI is retiring the gpt-4.1 and gpt-4o chat families (reported for 2027-01-14) and already shut gpt-5-mini down
// on 2026-12-11. Every text job now defaults to gpt-6-luna, the model the Chat AI has used since October.
// A saved setting that still names a retired model (ai_bots_config, ai_prompt_config, an OPENAI_MODEL env var) is
// moved to gpt-6-luna here, so an old row can never break a job again.
//
// gpt-6-luna is a reasoning model. On /v1/chat/completions it rejects `max_tokens` (use `max_completion_tokens`) and
// rejects a non-default `temperature` unless reasoning is off. Its hidden reasoning also counts against the token
// limit, so a short limit (a classifier's 30 tokens) can come back empty. Our jobs are short extract/classify/write
// tasks that ran fine on gpt-4.1-mini without reasoning, so they run with reasoning off.

export const DEFAULT_TEXT_MODEL = 'gpt-6-luna'

const RETIRED = /^(gpt-4\.1|gpt-4o|gpt-4-turbo|gpt-4|gpt-3\.5-turbo|gpt-5-mini|gpt-5-nano)(-mini|-nano)?(-\d{4}-\d{2}-\d{2})?$/

export function resolveTextModel(model) {
  const m = typeof model === 'string' ? model.trim() : ''
  if (!m || m === 'default' || RETIRED.test(m)) return DEFAULT_TEXT_MODEL
  return m
}

// gpt-6 family: reasoning can be switched off ('none'), and then temperature is accepted.
const reasoningOff = (model) => /^gpt-6/.test(model)
// gpt-5 / o-series: reasoning cannot be switched off, and temperature is rejected outright.
const reasoningOnly = (model) => /^(gpt-5|o\d)/.test(model)

// Request fields for /v1/chat/completions.
export function chatCompletionParams(model, { temperature, maxTokens } = {}) {
  const out = {}
  if (reasoningOff(model)) {
    out.reasoning_effort = 'none'
    if (temperature != null) out.temperature = temperature
    if (maxTokens != null) out.max_completion_tokens = maxTokens
  } else if (reasoningOnly(model)) {
    // Leave room for hidden reasoning so the visible answer is not cut to nothing.
    if (maxTokens != null) out.max_completion_tokens = Math.max(maxTokens * 4, 1024)
  } else {
    if (temperature != null) out.temperature = temperature
    if (maxTokens != null) out.max_tokens = maxTokens
  }
  return out
}

// Request fields for /v1/responses.
export function responsesParams(model, { maxOutputTokens } = {}) {
  const out = {}
  if (reasoningOff(model)) {
    out.reasoning = { effort: 'none' }
    if (maxOutputTokens != null) out.max_output_tokens = maxOutputTokens
  } else if (reasoningOnly(model)) {
    if (maxOutputTokens != null) out.max_output_tokens = Math.max(maxOutputTokens * 4, 1024)
  } else if (maxOutputTokens != null) {
    out.max_output_tokens = maxOutputTokens
  }
  return out
}
