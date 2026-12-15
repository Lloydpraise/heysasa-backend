import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveTextModel, chatCompletionParams, responsesParams, DEFAULT_TEXT_MODEL } from '../src/lib/openaiModels.js'

test('retired and empty model names move to gpt-6-luna', () => {
  assert.equal(DEFAULT_TEXT_MODEL, 'gpt-6-luna')
  for (const m of ['gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4.1', 'gpt-4o-mini', 'gpt-4o', 'gpt-4o-mini-2024-07-18', 'gpt-5-mini', 'default', '', null, undefined, '  ']) {
    assert.equal(resolveTextModel(m), 'gpt-6-luna', String(m))
  }
  assert.equal(resolveTextModel('gpt-6-luna'), 'gpt-6-luna')
  assert.equal(resolveTextModel('gpt-6'), 'gpt-6')
})

test('gpt-6-luna gets reasoning off, max_completion_tokens and keeps temperature', () => {
  assert.deepEqual(chatCompletionParams('gpt-6-luna', { temperature: 0, maxTokens: 30 }), { reasoning_effort: 'none', temperature: 0, max_completion_tokens: 30 })
  assert.deepEqual(responsesParams('gpt-6-luna', { maxOutputTokens: 4000 }), { reasoning: { effort: 'none' }, max_output_tokens: 4000 })
})

test('older non-reasoning models keep max_tokens; gpt-5/o-series drop temperature', () => {
  assert.deepEqual(chatCompletionParams('gpt-4.1-mini', { temperature: 0.2, maxTokens: 100 }), { temperature: 0.2, max_tokens: 100 })
  assert.deepEqual(chatCompletionParams('o4-mini', { temperature: 0.2, maxTokens: 100 }), { max_completion_tokens: 1024 })
})
