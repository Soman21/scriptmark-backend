// Marking goes Groq 120b, then Cloudflare 120b, then Groq 20b, and pauses
// only when all three are out for the day. Tested against stand-in Groq and
// Cloudflare servers (real HTTP on localhost) that enforce the documented
// free limits: Groq 8,000 tokens a minute and 200,000 a day (rolling) per
// model; Cloudflare 10,000 neurons a day, reset at 00:00 UTC, refused with
// error 3036. A fake clock runs both servers and the marking code, and the
// marking code's waits move it on, so a "day" passes in milliseconds.
// Run with: npm test
import { test, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { scoreScriptAgainstGuide, resetScoringModel, assistantChat, BACKUP_NOTE, AI_DAILY_LIMIT, msToUtcMidnight } from '../src/lib/groq.js'
import { trackUsage, usageSummary } from '../src/lib/aiUsage.js'

// ECE 542 sized: 6 questions of 3 parts, about 6,000 characters of script.
const questions = []
for (const n of ['1', '2', '3', '4', '5', '6']) {
  for (const sub of ['a', 'b', 'c']) {
    questions.push({
      id: `q${n}${sub}`, number: n, subLabel: sub, text: `Explain part ${n}${sub} of the topic. `.repeat(4),
      modelAnswer: 'A normalised relation has no repeating groups. '.repeat(6), keywords: 'normal form', maxMarks: 5,
      steps: [{ description: 'Defines the term', marks: 2 }, { description: 'Gives an example', marks: 3 }],
    })
  }
}
const script = 'The student wrote about functional dependencies and keys. '.repeat(100)

// ---- fake clock ----
const realNow = Date.now
let clock
const sleep = async (ms) => { clock += ms }
const opts = { sleep }

// ---- stand-in servers ----
const tokensOf = (body) => Math.ceil(JSON.stringify(body.messages).length / 4)
const REPLY_TOKENS = 1800
const groqLog = new Map() // model -> [{ at, tokens }]
let cfDay = null
let cfNeurons = 0
let cfBusy = 0 // answer 429 3040 this many times
const seen = [] // { service, model, body }

function groqAnswer(body) {
  const model = body.model
  const need = tokensOf(body) + REPLY_TOKENS
  const log = groqLog.get(model) || []
  groqLog.set(model, log)
  const since = (ms) => log.filter((e) => e.at > clock - ms)
  if (need > 8000) {
    return [413, { error: { message: `Request too large for model \`${model}\` on tokens per minute (TPM): Limit 8000, Requested ${need}` } }]
  }
  const day = since(24 * 3600 * 1000)
  const usedDay = day.reduce((s, e) => s + e.tokens, 0)
  if (usedDay + need > 200000) {
    // Rolling: wait until enough of the oldest calls leave the window.
    let freed = 0
    let until = clock
    for (const e of day) { freed += e.tokens; until = e.at + 24 * 3600 * 1000; if (usedDay - freed + need <= 200000) break }
    const s = (until - clock) / 1000
    return [429, { error: { message: `Rate limit reached for model \`${model}\` on tokens per day (TPD): Limit 200000, Used ${usedDay}, Requested ${need}. Please try again in ${Math.floor(s / 60)}m${(s % 60).toFixed(3)}s.` } }]
  }
  const usedMin = since(60 * 1000).reduce((s, e) => s + e.tokens, 0)
  if (usedMin + need > 8000) {
    return [429, { error: { message: `Rate limit reached for model \`${model}\` on tokens per minute (TPM): Limit 8000, Used ${usedMin}, Requested ${need}. Please try again in 20.5s.` } }]
  }
  log.push({ at: clock, tokens: need })
  return [200, reply(body, tokensOf(body))]
}

function cfAnswer(body) {
  const day = new Date(clock).toISOString().slice(0, 10)
  if (day !== cfDay) { cfDay = day; cfNeurons = 0 }
  if (cfBusy > 0) { cfBusy--; return [429, { errors: [{ message: 'AiError: Capacity temporarily exceeded, please try again.', code: 3040 }], success: false }] }
  if (cfNeurons >= 10000) {
    return [429, { errors: [{ message: 'AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare\'s Workers Paid plan', code: 3036 }], success: false }]
  }
  const input = tokensOf(body)
  cfNeurons += Math.round((input * 31818 + REPLY_TOKENS * 68182) / 1e6)
  return [200, reply(body, input)]
}

// Full marks for every question id found in the prompt.
function reply(body, input) {
  const text = body.messages.map((m) => m.content).join('\n')
  const results = questions.filter((q) => text.includes(`Question ID: ${q.id}\n`)).map((q) => ({
    questionId: q.id, suggestedScore: 5, answerText: 'answer', confidence: 'high', reasoning: 'Covers both points', remark: 'Well explained',
    stepBreakdown: q.steps.map((s) => ({ description: s.description, marks: s.marks, awarded: s.marks, attempt: false, reasoning: 'ok' })),
  }))
  return { choices: [{ message: { role: 'assistant', content: JSON.stringify({ results }) }, finish_reason: 'stop' }], usage: { prompt_tokens: input, completion_tokens: REPLY_TOKENS } }
}

let server
let base
const realFetch = globalThis.fetch

before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw)
      const cf = req.url.startsWith('/cloudflare')
      seen.push({ service: cf ? 'cloudflare' : 'groq', model: body.model, body, url: req.url, auth: req.headers.authorization })
      const [status, out] = cf ? cfAnswer(body) : groqAnswer(body)
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})

after(() => server.close())

beforeEach(() => {
  clock = Date.UTC(2027, 0, 2, 9, 0, 0) // 09:00 UTC
  Date.now = () => clock
  resetScoringModel()
  groqLog.clear()
  cfDay = null
  cfNeurons = 0
  cfBusy = 0
  seen.length = 0
  process.env.CLOUDFLARE_ACCOUNT_ID = 'acct'
  process.env.CLOUDFLARE_API_TOKEN = 'cf-token'
  // Send the real URLs to the stand-in servers.
  globalThis.fetch = (url, init) => {
    const u = String(url)
    if (u.startsWith('https://api.groq.com/')) return realFetch(`${base}/groq${new URL(u).pathname}`, init)
    if (u.startsWith('https://api.cloudflare.com/')) return realFetch(`${base}/cloudflare${new URL(u).pathname}`, init)
    throw new Error(`unexpected URL ${u}`)
  }
})

afterEach(() => {
  Date.now = realNow
  globalThis.fetch = realFetch
  delete process.env.CLOUDFLARE_ACCOUNT_ID
  delete process.env.CLOUDFLARE_API_TOKEN
  delete process.env.CLOUDFLARE_MARKING
})

async function markUntilPaused(max = 200) {
  const scripts = []
  for (let i = 0; i < max; i++) {
    const from = seen.length
    try {
      const { result, usage } = await trackUsage(() => scoreScriptAgainstGuide(script, questions, opts))
      scripts.push({ result, usage, calls: seen.slice(from) })
    } catch (err) {
      return { scripts, err, calls: seen.slice(from) }
    }
  }
  throw new Error('never paused')
}

test('the three models are used in order, and marking pauses only when all are out', async () => {
  const { scripts, err } = await markUntilPaused()
  assert.equal(err.code, AI_DAILY_LIMIT)
  const order = []
  for (const c of seen) { const k = `${c.service} ${c.model}`; if (order.at(-1) !== k) order.push(k) }
  assert.deepEqual(order, ['groq openai/gpt-oss-120b', 'cloudflare @cf/openai/gpt-oss-120b', 'groq openai/gpt-oss-20b'])
  // Every script that finished has a mark for every part.
  for (const s of scripts) assert.equal(s.result.filter((r) => r.suggestedScore === 5).length, questions.length)
  // Only the 20b's marks carry the backup note; Cloudflare's are the full model's.
  const notes = scripts.map((s) => s.result.filter((r) => r.reasoning.includes(BACKUP_NOTE)).length)
  const cfScripts = scripts.filter((s) => s.usage.some((u) => u.service === 'cloudflare' && u.calls > u.refused))
  assert.ok(cfScripts.length >= 5, `Cloudflare marked ${cfScripts.length} scripts`)
  for (const s of cfScripts) {
    const cfOnly = s.usage.every((u) => u.model !== 'openai/gpt-oss-20b' || u.calls === u.refused)
    if (cfOnly) assert.equal(s.result.filter((r) => r.reasoning.includes(BACKUP_NOTE)).length, 0)
  }
  assert.ok(notes.at(-1) > 0)
  console.log(`stand-in day: ${scripts.length} scripts marked, ${cfScripts.length} on Cloudflare; Cloudflare neurons ${cfNeurons}`)
})

test('a script that runs out on Groq 120b partway carries on with Cloudflare, and the usage log says who marked what', async () => {
  const { scripts } = await markUntilPaused()
  const switched = scripts.find((s) => s.usage.some((u) => u.model === 'openai/gpt-oss-120b' && u.calls > u.refused) && s.usage.some((u) => u.service === 'cloudflare' && u.calls > u.refused))
  assert.ok(switched, 'one script used both Groq 120b and Cloudflare')
  assert.equal(switched.result.length, questions.length)
  assert.ok(switched.result.every((r) => !r.reasoning.includes(BACKUP_NOTE)))
  const line = usageSummary(switched.usage)
  assert.match(line, /groq openai\/gpt-oss-120b marking: \d+ calls? \(\d+ refused\)/)
  assert.match(line, /cloudflare @cf\/openai\/gpt-oss-120b marking: \d+ calls?, [\d,]+ in, [\d,]+ out \(about [\d,]+ neurons\)/)
})

test('requests to Cloudflare use its URL, token and reply limit, with no Groq only fields', async () => {
  cfBusy = 0
  // Use up Groq 120b first.
  for (let i = 0; i < 200 && !seen.some((c) => c.service === 'cloudflare'); i++) await scoreScriptAgainstGuide(script, questions, opts)
  const c = seen.find((x) => x.service === 'cloudflare')
  assert.equal(c.url, '/cloudflare/client/v4/accounts/acct/ai/v1/chat/completions')
  assert.equal(c.auth, 'Bearer cf-token')
  assert.equal(c.body.max_tokens, 8192)
  assert.equal(c.body.response_format, undefined)
  assert.equal(c.body.reasoning_effort, undefined)
  assert.equal(c.body.temperature, 0.2)
})

test("Cloudflare's allowance comes back at 00:00 UTC", async () => {
  const { err } = await markUntilPaused()
  assert.equal(err.code, AI_DAILY_LIMIT)
  const before = seen.length
  // Just after midnight UTC: Groq's rolling day is still mostly spent, Cloudflare is fresh.
  clock += msToUtcMidnight(clock) + 1000
  const result = await scoreScriptAgainstGuide(script, questions, opts)
  assert.equal(result.length, questions.length)
  const after = seen.slice(before).map((c) => `${c.service} ${c.model}`)
  assert.ok(after.includes('cloudflare @cf/openai/gpt-oss-120b'), after.join(', '))
  assert.ok(result.every((r) => !r.reasoning.includes(BACKUP_NOTE)))
})

test('Cloudflare busy: the request goes straight to the next model, and Cloudflare is tried again later', async () => {
  // Groq 120b out for the day.
  groqLog.set('openai/gpt-oss-120b', [{ at: clock - 1000, tokens: 200000 }])
  cfBusy = 1
  const result = await scoreScriptAgainstGuide(script, questions, opts)
  assert.equal(result.length, questions.length)
  assert.ok(result.some((r) => r.reasoning.includes(BACKUP_NOTE)))
  assert.deepEqual(seen.slice(0, 3).map((c) => c.service + ' ' + c.model), ['groq openai/gpt-oss-120b', 'cloudflare @cf/openai/gpt-oss-120b', 'groq openai/gpt-oss-20b'])
  clock += 11 * 60 * 1000
  const from = seen.length
  const again = await scoreScriptAgainstGuide(script, questions, opts)
  assert.equal(seen[from].service, 'cloudflare')
  assert.ok(again.every((r) => !r.reasoning.includes(BACKUP_NOTE)))
})

test('without Cloudflare keys marking behaves as before: 120b, then 20b, then pause', async () => {
  delete process.env.CLOUDFLARE_ACCOUNT_ID
  const { err } = await markUntilPaused()
  assert.equal(err.code, AI_DAILY_LIMIT)
  assert.ok(!seen.some((c) => c.service === 'cloudflare'))
  assert.ok(seen.some((c) => c.model === 'openai/gpt-oss-20b'))
})

test('CLOUDFLARE_MARKING=0 leaves Cloudflare to the assistants', async () => {
  process.env.CLOUDFLARE_MARKING = '0'
  groqLog.set('openai/gpt-oss-120b', [{ at: clock - 1000, tokens: 200000 }])
  await scoreScriptAgainstGuide(script, questions, opts)
  assert.ok(!seen.some((c) => c.service === 'cloudflare'))
})

test('once marking has used up Cloudflare for the day, the assistants go straight to Groq', async () => {
  await markUntilPaused()
  const from = seen.length
  // Groq's backup is spent too by now, so the question may be refused; either
  // way it is not sent to Cloudflare first.
  await assistantChat({ messages: [{ role: 'user', content: 'hi' }] }).catch(() => null)
  assert.equal(seen[from].service, 'groq')
  assert.ok(!seen.slice(from).some((c) => c.service === 'cloudflare'))
})
