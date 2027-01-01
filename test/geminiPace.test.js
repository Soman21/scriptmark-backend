import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { paceGemini, holdGemini, resetGeminiPace } from '../src/lib/geminiPace.js'

let clock
const opts = () => ({ now: () => clock, sleep: async (ms) => { clock += ms } })
beforeEach(() => {
  resetGeminiPace()
  clock = 1_000_000
  delete process.env.GEMINI_RPM
})

test('parallel pages start one gap apart (10 a minute by default)', async () => {
  const starts = []
  await Promise.all([1, 2, 3, 4].map(async () => {
    const o = opts()
    const t0 = clock
    let waited = 0
    await paceGemini('m', { now: () => t0, sleep: async (ms) => { waited = ms } })
    starts.push(t0 + waited)
  }))
  starts.sort((a, b) => a - b)
  assert.deepEqual(starts.map((s) => s - starts[0]), [0, 6000, 12000, 18000])
})

test('GEMINI_RPM sets the gap; models are paced apart', async () => {
  process.env.GEMINI_RPM = '15'
  await paceGemini('a', opts())
  const before = clock
  await paceGemini('a', opts())
  assert.equal(clock - before, 4000)
  const b = clock
  await paceGemini('b', opts())
  assert.equal(clock, b)
})

test('a per minute 429 holds every request to that model', async () => {
  holdGemini('m', 30000, clock)
  const before = clock
  await paceGemini('m', opts())
  assert.equal(clock - before, 30000)
})
