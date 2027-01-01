import { test } from 'node:test'
import assert from 'node:assert/strict'

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0])

async function run(reply, status = 200) {
  process.env.GEMINI_API_KEY = 'k'
  const calls = []
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return {
      ok: status === 200,
      status,
      text: async () => 'bad',
      json: async () => reply,
    }
  }
  const { extractTextFromImage } = await import('../src/lib/vision.js')
  return { calls, call: () => extractTextFromImage(png) }
}

const wrap = (obj) => ({ candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }] })

test('joins lines and scales boxes', async () => {
  const { call, calls } = await run(wrap({ lines: [{ text: ' Q1 ', box_2d: [100, 50, 150, 900] }, { text: 'ans', box_2d: [200, 50, 250, 400] }] }))
  const r = await call()
  assert.equal(r.text, 'Q1\nans')
  // Same [text, x, y, w, h] page fractions as ocrLines.js, for marked script ink.
  assert.deepEqual(r.lines, [['Q1', 0.05, 0.1, 0.85, 0.05], ['ans', 0.05, 0.2, 0.35, 0.05]])
  assert.equal(r.confidence, 0.8)
  assert.match(calls[0].url, /generateContent/)
  assert.equal(calls[0].opts.headers['x-goog-api-key'], 'k')
})

test('empty page gives empty text and zero confidence', async () => {
  const { call } = await run(wrap({ lines: [] }))
  assert.deepEqual(await call(), { text: '', confidence: 0, lines: [], model: 'gemini-3.5-flash' })
})

test('reads JSON wrapped in other text, drops bad boxes', async () => {
  const { call } = await run(wrap('here: {"lines":[{"text":"x","box_2d":[1,2]}]} done'))
  const r = await call()
  assert.equal(r.text, 'x')
  assert.deepEqual(r.lines, [])
})

test('api error throws', async () => {
  const { call } = await run({}, 400)
  await assert.rejects(call, /Gemini 400/)
})

test('a busy reply waits and reads the page again', async () => {
  process.env.GEMINI_API_KEY = 'k'
  const replies = [
    { ok: false, status: 503, text: async () => 'overloaded' },
    { ok: false, status: 429, text: async () => '{"retryDelay": "3s"}' },
    { ok: true, status: 200, json: async () => wrap({ lines: [{ text: 'hi' }] }) },
  ]
  globalThis.fetch = async () => replies.shift()
  const waits = []
  const { extractTextFromImage } = await import('../src/lib/vision.js')
  const r = await extractTextFromImage(png, { sleep: async (ms) => waits.push(ms) })
  assert.equal(r.text, 'hi')
  assert.deepEqual(waits, [2000, 3500])
})

const daily = (model) => ({ ok: false, status: 429, text: async () => `Quota exceeded: GenerateRequestsPerDayPerProjectPerModel-FreeTier ${model}` })

async function fresh() {
  process.env.GEMINI_API_KEY = 'k'
  delete process.env.GEMINI_OCR_MODEL
  delete process.env.GEMINI_OCR_FALLBACK_MODEL
  delete process.env.GEMINI_OCR_THINKING
  const mod = await import('../src/lib/vision.js')
  mod.resetReadingModels()
  return mod
}

const modelOf = (url) => /models\/([^:]+):/.exec(url)[1]

test('a daily limit moves the page to the fallback model', async () => {
  const { extractTextFromImage } = await fresh()
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(modelOf(String(url)))
    if (urls.length === 1) return daily('main')
    return { ok: true, status: 200, json: async () => wrap({ lines: [{ text: 'hi' }] }) }
  }
  const r = await extractTextFromImage(png, { sleep: async () => {} })
  assert.equal(r.text, 'hi')
  assert.equal(r.model, 'gemini-3.5-flash-lite')
  assert.deepEqual(urls, ['gemini-3.5-flash', 'gemini-3.5-flash-lite'])
  // The next page skips the spent model.
  const r2 = await extractTextFromImage(png, { sleep: async () => {} })
  assert.equal(r2.model, 'gemini-3.5-flash-lite')
  assert.equal(urls.length, 3)
})

test('pauses only when both models have used their day', async () => {
  const { extractTextFromImage } = await fresh()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return daily('x')
  }
  await assert.rejects(extractTextFromImage(png, { sleep: async () => {} }), (err) => err.code === 'AI_DAILY_LIMIT')
  assert.equal(calls, 2)
  // Later pages pause at once without calling Gemini.
  await assert.rejects(extractTextFromImage(png, { sleep: async () => {} }), (err) => err.code === 'AI_DAILY_LIMIT')
  assert.equal(calls, 2)
})

test('a per minute 429 still waits on the same model', async () => {
  const { extractTextFromImage } = await fresh()
  const urls = []
  const replies = [
    { ok: false, status: 429, text: async () => 'PerMinute {"retryDelay": "2s"}' },
    { ok: true, status: 200, json: async () => wrap({ lines: [{ text: 'ok' }] }) },
  ]
  globalThis.fetch = async (url) => {
    urls.push(modelOf(String(url)))
    return replies.shift()
  }
  const waits = []
  const r = await extractTextFromImage(png, { sleep: async (ms) => waits.push(ms) })
  assert.equal(r.model, 'gemini-3.5-flash')
  assert.deepEqual(urls, ['gemini-3.5-flash', 'gemini-3.5-flash'])
  assert.deepEqual(waits, [2500])
})

test('fallback can be set or turned off', async () => {
  const { readingModels } = await fresh()
  assert.deepEqual(readingModels(), ['gemini-3.5-flash', 'gemini-3.5-flash-lite'])
  process.env.GEMINI_OCR_FALLBACK_MODEL = 'gemini-x'
  assert.deepEqual(readingModels(), ['gemini-3.5-flash', 'gemini-x'])
  process.env.GEMINI_OCR_FALLBACK_MODEL = 'none'
  assert.deepEqual(readingModels(), ['gemini-3.5-flash'])
  process.env.GEMINI_OCR_FALLBACK_MODEL = 'gemini-3.5-flash'
  assert.deepEqual(readingModels(), ['gemini-3.5-flash'])
  delete process.env.GEMINI_OCR_FALLBACK_MODEL
})

test('with no fallback a daily limit pauses after one call', async () => {
  const { extractTextFromImage } = await fresh()
  process.env.GEMINI_OCR_FALLBACK_MODEL = 'none'
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return daily('x')
  }
  await assert.rejects(extractTextFromImage(png, { sleep: async () => {} }), (err) => err.code === 'AI_DAILY_LIMIT')
  assert.equal(calls, 1)
  delete process.env.GEMINI_OCR_FALLBACK_MODEL
})

test('thinking level is sent only when set', async () => {
  const { extractTextFromImage } = await fresh()
  const bodies = []
  globalThis.fetch = async (url, opts) => {
    bodies.push(JSON.parse(opts.body))
    return { ok: true, status: 200, json: async () => wrap({ lines: [] }) }
  }
  await extractTextFromImage(png)
  process.env.GEMINI_OCR_THINKING = 'low'
  await extractTextFromImage(png)
  assert.equal(bodies[0].generationConfig.thinkingConfig, undefined)
  assert.deepEqual(bodies[1].generationConfig.thinkingConfig, { thinkingLevel: 'low' })
  delete process.env.GEMINI_OCR_THINKING
})

test('log line groups pages by model', async () => {
  const { pagesByModel } = await fresh()
  const r = (model) => ({ model })
  assert.equal(pagesByModel([r('a'), r('a'), r('b'), r('saved')]), 'pages 1-2 a; page 3 b; page 4 saved')
})

test('time to Pacific midnight', async () => {
  const { msToPacificMidnight } = await fresh()
  // 13:51 UTC on 1 Jan is 05:51 in Los Angeles, so 18h09m left.
  assert.equal(msToPacificMidnight(new Date('2027-01-01T13:51:00Z')), (18 * 3600 + 9 * 60) * 1000)
})
