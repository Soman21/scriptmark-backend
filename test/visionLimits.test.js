// Runs the vision look on a 16 page script against fake Gemini and Groq
// servers that enforce the documented free limits (checked 1 Jan 2027):
//  - Groq qwen/qwen3.8-27b: at most 3 images, each counted as 2,048 input
//    tokens; 8K tokens a minute (input plus requested output); 1,000
//    output tokens a minute on this account (a request asking for more is
//    refused as too large); 100 requests a day.
//  - Gemini: 20 MB per request in all; a daily limit is answered 429 with
//    a per day quota id.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

process.env.GEMINI_API_KEY = 'g'
process.env.GROQ_API_KEY = 'q'

const groq = await import('../src/lib/groq.js')
const { lookAtQuestions } = await import('../src/lib/visionLook.js')
const { resetGeminiLook } = await import('../src/lib/geminiVision.js')

const PAGE_BYTES = 1.2 * 1024 * 1024 // a colour JPEG page, a little over the usual size
const jpeg = Buffer.alloc(PAGE_BYTES, 0xff)
const pages = Array.from({ length: 16 }, (_, i) => ({ imageUrl: `https://store/p${i + 1}.jpg` }))
const texts = pages.map((_, i) => (i === 9 ? '5b) ER diagram' : 'answer text'))
const questions = [
  { id: 'd5b', number: '5', subLabel: 'b', text: 'Draw an ER diagram for the library', steps: [{ description: 'Entities', marks: 2, note: 'LABELS' }] },
  { id: 'd1d', number: '1', subLabel: 'd', text: 'Draw the three schema architecture', steps: [] },
  { id: 'c3', number: '3', subLabel: 'a', text: 'Calculate the number of blocks', isCalculationHeavy: true },
]

let clock = 0
let log
let geminiDayLeft
let groqMinute

function limitsFetch() {
  return async (url, opts = {}) => {
    url = String(url)
    if (url.startsWith('https://store/')) {
      return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => jpeg }
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      const size = Buffer.byteLength(opts.body)
      const body = JSON.parse(opts.body)
      const images = body.contents[0].parts.filter((p) => p.inline_data).length
      log.push({ service: 'gemini', images, size })
      if (size > 20 * 1024 * 1024) return { ok: false, status: 400, text: async () => 'Request payload size exceeds the limit: 20 MB' }
      if (geminiDayLeft <= 0) return { ok: false, status: 429, text: async () => 'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel-FreeTier' }
      geminiDayLeft--
      const prompt = body.systemInstruction.parts[0].text
      const reply = /transcript/.test(prompt)
        ? { transcript: 'blocks = 1000 / 10 = 100' }
        : { present: true, labelled: true, description: 'ER diagram with Book and Member', table: '' }
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }], usageMetadata: { promptTokenCount: images * 1120, candidatesTokenCount: 80 } }) }
    }
    // Groq
    const body = JSON.parse(opts.body)
    const user = body.messages[1].content
    const images = user.filter((c) => c.type === 'image_url').length
    const chars = body.messages[0].content.length + user.filter((c) => c.type === 'text').reduce((n, c) => n + c.text.length, 0)
    const out = body.max_completion_tokens
    const tokens = images * 2048 + Math.ceil(chars / 4) + (out || 0)
    log.push({ service: 'groq', images, tokens, out, reasoning: body.reasoning_effort })
    const refuse = (status, message) => ({ ok: false, status, headers: { get: () => null }, text: async () => JSON.stringify({ error: { message } }) })
    if (images > 3) return refuse(400, 'Too many images provided.  This model supports up to 3 images')
    if (!out || out > 1000) return refuse(429, `Request too large for model on output tokens per minute (OTPM): Limit 1000, Requested ${out || 1243}.`)
    if (tokens > 8000) return refuse(413, `Request too large on tokens per minute (TPM): Limit 8000, Requested ${tokens}`)
    const minute = Math.floor(clock / 60000)
    if (groqMinute.minute !== minute) groqMinute = { minute, tokens: 0, out: 0 }
    if (groqMinute.tokens + tokens > 8000 || groqMinute.out + out > 1000) {
      const wait = (60000 - (clock % 60000)) / 1000
      return refuse(429, `Rate limit reached on tokens per minute (TPM). Please try again in ${wait.toFixed(1)}s.`)
    }
    groqMinute.tokens += tokens
    groqMinute.out += out
    const prompt = body.messages[0].content
    const reply = /transcript/.test(prompt) ? { transcript: 'blocks = 100' } : { present: true, labelled: true, description: 'ER diagram', table: '' }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(reply) } }], usage: { prompt_tokens: tokens - out, completion_tokens: 60 } }) }
  }
}

const realSetTimeout = globalThis.setTimeout
beforeEach(() => {
  clock = 0
  log = []
  groqMinute = { minute: -1, tokens: 0, out: 0 }
  resetGeminiLook()
  globalThis.fetch = limitsFetch()
  // Waits move the fake clock instead of really waiting.
  globalThis.setTimeout = (fn, ms) => { clock += ms; return realSetTimeout(fn, 0) }
})

const run = () => lookAtQuestions({
  pages, pageTexts: texts, questions,
  transcribe: groq.transcribeCalculationFromImage,
  describe: groq.describeDiagramFromImage,
  isDailyLimit: (e) => e.code === 'AI_DAILY_LIMIT',
  maxImages: groq.lookImageLimit,
})

test('Gemini first: every look fits, one request per part, nothing unchecked', async () => {
  geminiDayLeft = 100
  const { extras, seenById, unchecked } = await run()
  assert.equal(unchecked.size, 0)
  assert.ok(log.every((r) => r.service === 'gemini' && r.size <= 20 * 1024 * 1024))
  assert.equal(seenById.get('d5b').description, 'ER diagram with Book and Member')
  assert.ok(extras.c3.working)
  // 5b found on page 10: one request. 1d and 3a not found: scanned 8 pages a time, stopping once seen.
  assert.deepEqual(log.map((r) => r.images), [8, 3, 8])
})

test('Gemini day spent: looks move to Groq and every Groq request is within its limits', async () => {
  geminiDayLeft = 0
  const { seenById, extras, unchecked } = await run()
  assert.equal(unchecked.size, 0)
  const groqCalls = log.filter((r) => r.service === 'groq')
  assert.ok(groqCalls.length > 0)
  for (const r of groqCalls) {
    assert.ok(r.images <= 3, 'at most 3 images')
    assert.ok(r.out <= 1000, 'output under the 1,000 a minute cap')
    assert.ok(r.tokens <= 8000, 'fits 8K tokens a minute on its own')
    assert.equal(r.reasoning, 'none')
  }
  // The Gemini day is remembered: only the first look asked Gemini.
  assert.equal(log.filter((r) => r.service === 'gemini').length, 1)
  assert.ok(seenById.get('d5b'))
  assert.ok(extras.c3.working)
})

test('two Groq looks in the same minute wait for the next minute instead of failing', async () => {
  process.env.GEMINI_LOOK_MODEL = 'none'
  try {
    const { unchecked } = await run()
    assert.equal(unchecked.size, 0)
    assert.ok(clock >= 60000, 'waited at least once')
    assert.ok(log.some((r) => r.service === 'groq'))
  } finally {
    delete process.env.GEMINI_LOOK_MODEL
  }
})

test('a look that cannot be done at all marks the part unchecked', async () => {
  geminiDayLeft = 0
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://store/')) return limitsFetch()(url, opts)
    if (String(url).includes('generativelanguage')) return { ok: false, status: 500, text: async () => 'internal' }
    return { ok: false, status: 400, headers: { get: () => null }, text: async () => 'bad request' }
  }
  const { unchecked } = await run()
  assert.deepEqual([...unchecked].sort(), ['c3', 'd1d', 'd5b'])
})
