import { test } from 'node:test'
import assert from 'node:assert/strict'
import { failureReason, recordFailure, markFailures } from '../src/lib/markFailure.js'

test('turns marking errors into a short reason', () => {
  assert.equal(failureReason(new Error('Groq API error (413): {"error":{"message":"Request too large for model on tokens per minute (TPM): Limit 8000, Requested 14200"}}')), 'Request too large')
  assert.equal(failureReason(new Error('Groq API error (401): Invalid API Key')), 'API key rejected')
  assert.equal(failureReason(new Error('Groq API error (429): Rate limit reached')), 'Rate limit reached')
  assert.equal(failureReason(new Error('Groq API error (503): over capacity')), 'Service unavailable')
  assert.equal(failureReason(new Error('Vision OCR failed: PERMISSION_DENIED')), 'Page reading failed')
  assert.equal(failureReason(new Error('something odd')), 'Marking failed')
  assert.equal(failureReason(new SyntaxError("Expected ',' or '}' after property value in JSON at position 118")), 'Marking failed')
  assert.equal(failureReason(new Error('Page reading failed for pages 3, 7')), 'Page reading failed')
  assert.equal(failureReason(Object.assign(new Error('Gemini 429: quota'), { code: 'AI_DAILY_LIMIT' })), 'Daily limit reached')
  assert.equal(failureReason(new Error('Gemini 503: overloaded')), 'Service unavailable')
  // Short standard terms: never about AI replies, no dashes.
  for (const m of ['(413) x', '(401)', '(429)', '(503)', 'ocr', 'json', 'x']) assert.doesNotMatch(failureReason(new Error(m)), /AI|reply|-/)
})

test('keeps the reason per script', () => {
  recordFailure('s1', new Error('Groq API error (413): too big'))
  assert.equal(markFailures.get('s1').reason, 'Request too large')
  markFailures.delete('s1')
})
