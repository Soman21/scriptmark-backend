// Reads page images with the Gemini API. Replaces Google Cloud Vision, which
// needs a billing account. Keeps the same return shape ({ text, confidence })
// and adds `lines` with a box per line, so marked script ink can be placed.

import { recordUsage } from './aiUsage.js'
import { paceGemini, holdGemini, resetGeminiPace } from './geminiPace.js'

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
const DEFAULT_MODEL = 'gemini-3.5-flash'
// Used when the main model's daily free allowance is spent. Free limits are
// counted per model, so a second model gives a second daily allowance.
// Flash-Lite is Google's model for document parsing and reads images.
// GEMINI_OCR_FALLBACK_MODEL=none turns the fallback off.
const DEFAULT_FALLBACK_MODEL = 'gemini-3.5-flash-lite'

const LINES_SCHEMA = {
  type: 'object',
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          box_2d: { type: 'array', items: { type: 'integer' } },
        },
        required: ['text'],
      },
    },
  },
  required: ['lines'],
}
// Set false once the API refuses the structured reply field.
let schemaOn = process.env.GEMINI_OCR_SCHEMA !== 'off'

const PROMPT = [
  'Read all the writing on this page of a handwritten exam script, top to bottom.',
  'Copy it exactly as written, including crossings out, numbers, symbols and spelling mistakes. Do not correct, summarise or add anything.',
  'Reply with JSON only: {"lines":[{"text":"...","box_2d":[ymin,xmin,ymax,xmax]}]}.',
  'One entry per written line. box_2d uses whole numbers from 0 to 1000 relative to the page (0,0 is top left).',
  'If the page has no writing, reply {"lines":[]}.',
].join(' ')

export async function toImage(input) {
  if (Buffer.isBuffer(input)) return { data: input, mimeType: sniffMime(input) }
  const res = await fetch(input)
  if (!res.ok) throw new Error(`Could not download page image (${res.status})`)
  const data = Buffer.from(await res.arrayBuffer())
  const header = res.headers.get('content-type')
  return { data, mimeType: header && header.startsWith('image/') ? header.split(';')[0] : sniffMime(data) }
}

function sniffMime(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif'
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp'
  return 'image/jpeg'
}

function cleanBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null
  const [a, b, c, d] = box.map((n) => Math.min(1000, Math.max(0, Number(n))))
  if ([a, b, c, d].some((n) => Number.isNaN(n))) return null
  return { top: a / 1000, left: b / 1000, bottom: c / 1000, right: d / 1000 }
}

const r4 = (n) => Math.round(n * 10000) / 10000

// Same shape as ocrLines.js, [[text, x, y, w, h], ...] as page fractions,
// so marked script ink is placed the same way it was with Google Vision.
// Lines without a usable box are left out of the positions, not the text.
export function toOcrLines(read) {
  return read
    .filter((l) => l.box && l.box.right > l.box.left && l.box.bottom > l.box.top)
    .map((l) => [l.text, r4(l.box.left), r4(l.box.top), r4(l.box.right - l.box.left), r4(l.box.bottom - l.box.top)])
}

// Reads the reply's lines. Returns null when the reply cannot be read at
// all. A reply that is not valid JSON (for example a quote in the student's
// writing left unescaped, or a reply cut off at the output limit) is
// salvaged line by line: every complete {"text": ..., "box_2d": [...]}
// entry is kept.
export function parseLines(raw) {
  const tidy = (list) =>
    list.map((l) => ({ text: String(l?.text ?? '').trim(), box: cleanBox(l?.box_2d) })).filter((l) => l.text)
  const tryJson = (str) => {
    try {
      return JSON.parse(str)
    } catch {
      return undefined
    }
  }
  let parsed = tryJson(raw)
  if (parsed === undefined) {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) parsed = tryJson(raw.slice(start, end + 1))
  }
  if (parsed !== undefined) return tidy(Array.isArray(parsed?.lines) ? parsed.lines : [])
  // Salvage: each entry starts with "text": and ends at its box, or at the
  // next entry. Inner quotes are kept as written.
  const out = []
  const entry = /"text"\s*:\s*"([\s\S]*?)"\s*(?:,\s*"box_2d"\s*:\s*\[([^\]]*)\])?\s*}\s*(?=,\s*{|\]|$)/g
  for (const m of raw.matchAll(entry)) {
    const text = m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    const box = m[2] ? m[2].split(',').map((n) => Number(n.trim())) : null
    out.push({ text, box_2d: box })
  }
  if (out.length) return tidy(out)
  if (/"lines"\s*:\s*\[\s*\]/.test(raw)) return []
  return null
}

// Gemini answers 429 when the minute's allowance is used and 503 when it is
// busy. Both clear by themselves, so the page waits and is read again
// instead of the script being flagged. A daily limit cannot clear soon: the
// page moves to the fallback model, and only when every model has used its
// day is AI_DAILY_LIMIT passed on so the marking run pauses (Resume).
const RETRYABLE = new Set([429, 500, 502, 503, 504])
const MAX_TRIES = 5
export const AI_DAILY_LIMIT = 'AI_DAILY_LIMIT'

// Gemini's error says how long to wait, e.g. "retryDelay": "34s".
export function geminiWaitMs(body) {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(String(body || ''))
  return m ? Math.min(Math.ceil(Number(m[1]) * 1000) + 500, 60000) : null
}

// Daily limits reset at midnight Pacific time (Gemini rate limits page).
export function msToPacificMidnight(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(now)
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0)
  const left = 86400 - (get('hour') * 3600 + get('minute') * 60 + get('second'))
  return Math.max(left, 60) * 1000
}

// model -> time its daily allowance comes back. Kept in server memory, so
// the pages after the first refusal go straight to the next model instead
// of being refused again.
const spentUntil = new Map()

export function readingModels() {
  const main = process.env.GEMINI_OCR_MODEL || DEFAULT_MODEL
  const fallbackEnv = (process.env.GEMINI_OCR_FALLBACK_MODEL || '').trim()
  const fallback = fallbackEnv.toLowerCase() === 'none' ? '' : fallbackEnv || DEFAULT_FALLBACK_MODEL
  return fallback && fallback !== main ? [main, fallback] : [main]
}

function modelsLeft(now = Date.now()) {
  return readingModels().filter((m) => !(spentUntil.get(m) > now))
}

// Only for tests.
export function resetReadingModels() {
  spentUntil.clear()
  resetGeminiPace()
  schemaOn = process.env.GEMINI_OCR_SCHEMA !== 'off'
}

// Per minute waits do not use up a try: the page waits with every other
// page for that model (geminiPace.js). Only errors that may not clear
// count, up to MAX_TRIES; at most MAX_MINUTE_WAITS per minute waits.
const MAX_MINUTE_WAITS = 12

async function readWith(model, buildRequest, apiKey, sleep) {
  let waits = 0
  for (let attempt = 1; ; ) {
    await paceGemini(model, { sleep })
    const res = await fetch(`${API_BASE}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: buildRequest(),
    })
    if (res.ok) return res
    const body = await res.text().catch(() => '')
    recordUsage({ service: 'gemini', model, job: 'page reading', refused: true })
    const err = new Error(`Gemini ${res.status}: ${body.slice(0, 300)}`)
    err.status = res.status
    if (res.status === 429 && /per ?day/i.test(body)) {
      err.code = AI_DAILY_LIMIT
      throw err
    }
    // The structured reply format was refused: read without it from now on.
    if (res.status === 400 && schemaOn && /responseFormat|response_format|Unknown name|Invalid JSON payload/i.test(body)) {
      schemaOn = false
      console.warn(`Page reading: ${model} refused the reply format, reading without it`)
      continue
    }
    if (res.status === 429 && waits < MAX_MINUTE_WAITS) {
      waits++
      const ms = geminiWaitMs(body) ?? 15000
      holdGemini(model, ms)
      console.warn(`Page reading waits ${Math.round(ms / 1000)}s for Gemini ${model} per minute limit (${waits} of ${MAX_MINUTE_WAITS})`)
      continue
    }
    if (!RETRYABLE.has(res.status) || attempt >= MAX_TRIES) throw err
    attempt++
    console.warn(`Page reading waits for Gemini ${model} (${res.status}), try ${attempt} of ${MAX_TRIES}`)
    await sleep(geminiWaitMs(body) ?? Math.min(2000 * 2 ** (attempt - 2), 30000))
  }
}

// Which model read which pages, for the log:
// "pages 1-10 gemini-3.5-flash; pages 11-16 gemini-3.5-flash-lite"
export function pagesByModel(results) {
  const runs = []
  results.forEach((r, i) => {
    const model = r.model || 'unknown'
    const last = runs[runs.length - 1]
    if (last && last.model === model) last.end = i + 1
    else runs.push({ model, start: i + 1, end: i + 1 })
  })
  return runs.map((r) => `${r.start === r.end ? `page ${r.start}` : `pages ${r.start}-${r.end}`} ${r.model}`).join('; ')
}

export async function extractTextFromImage(imageUrl, options = {}) {
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set')
  let models = modelsLeft()
  if (!models.length) {
    const err = new Error(`Gemini daily limit reached for ${readingModels().join(' and ')}`)
    err.code = AI_DAILY_LIMIT
    throw err
  }
  const image = await toImage(imageUrl)
  // Optional: GEMINI_OCR_THINKING=minimal|low|medium|high. Unset keeps each
  // model's own default. Thinking tokens count as output.
  const thinking = (process.env.GEMINI_OCR_THINKING || '').trim().toLowerCase()
  const data64 = image.data.toString('base64')
  // Structured output (a JSON schema) makes Gemini return valid JSON, so a
  // quote in the student's writing is escaped instead of breaking the
  // reply. If the API refuses the field, reading goes on without it.
  const buildRequest = () => JSON.stringify({
    contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: image.mimeType, data: data64 } }] }],
    generationConfig: {
      temperature: 0,
      ...(schemaOn
        ? { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: LINES_SCHEMA } } }
        : { responseMimeType: 'application/json' }),
      ...(thinking ? { thinkingConfig: { thinkingLevel: thinking } } : {}),
    },
  })

  // A reply that cannot be read is asked for again, up to twice.
  let read = null
  let model
  let finish = ''
  for (let tries = 1; ; tries++) {
    let res
    for (;;) {
      model = models[0]
      try {
        res = await readWith(model, buildRequest, apiKey, sleep)
        break
      } catch (err) {
        if (err.code !== AI_DAILY_LIMIT) throw err
        spentUntil.set(model, Date.now() + msToPacificMidnight())
        models = modelsLeft()
        if (!models.length) throw err
        console.warn(`Page reading: ${model} daily limit reached, switching to ${models[0]}`)
      }
    }
    const data = await res.json()
    recordUsage({ service: 'gemini', model, job: 'page reading', data })
    finish = data?.candidates?.[0]?.finishReason || ''
    const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || ''
    if (!raw) return { text: '', confidence: 0, lines: [], model }
    read = parseLines(raw)
    if (read) break
    if (tries >= 3) throw new Error(`Page reading failed: reply could not be read (${model}${finish ? `, ${finish}` : ''})`)
    console.warn(`Page reading: ${model} reply could not be read${finish ? ` (${finish})` : ''}, asking again (${tries + 1} of 3)`)
  }

  const text = read.map((l) => l.text).join('\n').trim()
  const lines = toOcrLines(read)
  if (finish === 'MAX_TOKENS') console.warn(`Page reading: ${model} reply was cut off at the output limit; kept ${read.length} line(s)`)
  // Gemini gives no confidence score, so a fixed middling value is used and
  // the page still goes to review like any other read.
  return { text, confidence: text ? 0.8 : 0, lines, model }
}
