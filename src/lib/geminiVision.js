// The vision look (drawings, tables, calculations, guide figures) on Gemini.
// Tried before the Groq vision model because Groq's free tier is tight for
// images: qwen takes at most 3 images, counts each as 2,048 tokens against
// 8K tokens a minute, and this account has a 1,000 output tokens a minute
// cap. Gemini takes many images in one request (3,600 files, 20 MB in all,
// per Google's image understanding page), so a part's pages go in one call.
//
// GEMINI_LOOK_MODEL picks the model (default gemini-3.5-flash-lite, its own
// free daily allowance apart from gemini-3.5-flash used for page reading).
// GEMINI_LOOK_MODEL=none sends every look to Groq as before.

import { recordUsage } from './aiUsage.js'
import { paceGemini, holdGemini } from './geminiPace.js'
import { toImage, geminiWaitMs, msToPacificMidnight, AI_DAILY_LIMIT } from './vision.js'

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
const DEFAULT_LOOK_MODEL = 'gemini-3.5-flash-lite'
// Pages per request. Page images are colour JPEGs of about 0.5 to 1.5 MB;
// 8 stay well under the 20 MB inline limit once base64 encoded.
export const GEMINI_LOOK_MAX_IMAGES = Math.max(1, Number(process.env.GEMINI_LOOK_MAX_IMAGES) || 8)
const MAX_REQUEST_BYTES = 19 * 1024 * 1024
const RETRYABLE = new Set([429, 500, 502, 503, 504])
const MAX_TRIES = 4

let spentUntil = 0

export function lookModel() {
  if (!process.env.GEMINI_API_KEY) return null
  const env = (process.env.GEMINI_LOOK_MODEL || '').trim()
  if (env.toLowerCase() === 'none') return null
  return env || DEFAULT_LOOK_MODEL
}

// True when a look can go to Gemini now (key set, not turned off, the
// day's allowance not spent).
export function geminiLookReady(now = Date.now()) {
  return Boolean(lookModel()) && !(spentUntil > now)
}

// Only for tests.
export function resetGeminiLook() {
  spentUntil = 0
}

// systemPrompt: the look's instructions. texts: the text parts. imageUrls:
// page images. Returns the parsed JSON reply. Throws on any failure, with
// err.code AI_DAILY_LIMIT when the model's day is spent, so the caller can
// move the look to Groq.
export async function geminiVisionJson(systemPrompt, texts, imageUrls, options = {}) {
  const model = lookModel()
  if (!model) throw new Error('Gemini look is off')
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const job = options.job || 'vision'
  const images = await Promise.all(imageUrls.map((u) => toImage(u)))
  const parts = [
    ...texts.map((text) => ({ text })),
    ...images.map((img) => ({ inline_data: { mime_type: img.mimeType, data: img.data.toString('base64') } })),
  ]
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
  })
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new Error(`Gemini look request too large (${imageUrls.length} images)`)

  for (let attempt = 1; ; attempt++) {
    // Shares the per minute pace with page reading when both use one model.
    await paceGemini(model, { sleep })
    const res = await fetch(`${API_BASE}/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body,
    })
    if (res.ok) {
      const data = await res.json()
      recordUsage({ service: 'gemini', model, job, data })
      const raw = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('')
      if (!raw) throw new Error('Gemini look gave an empty reply')
      try {
        return JSON.parse(raw)
      } catch {
        const start = raw.indexOf('{')
        const end = raw.lastIndexOf('}')
        if (start < 0 || end <= start) throw new Error('Gemini look reply was not JSON')
        return JSON.parse(raw.slice(start, end + 1))
      }
    }
    const errText = await res.text().catch(() => '')
    recordUsage({ service: 'gemini', model, job, refused: true })
    const err = new Error(`Gemini look ${res.status}: ${errText.slice(0, 300)}`)
    if (res.status === 429 && /per ?day/i.test(errText)) {
      spentUntil = Date.now() + msToPacificMidnight()
      err.code = AI_DAILY_LIMIT
      throw err
    }
    if (!RETRYABLE.has(res.status) || attempt >= MAX_TRIES) throw err
    if (res.status === 429) holdGemini(model, geminiWaitMs(errText) ?? 15000)
    console.warn(`Look waits for Gemini ${model} (${res.status}), try ${attempt + 1} of ${MAX_TRIES}`)
    await sleep(geminiWaitMs(errText) ?? Math.min(2000 * 2 ** (attempt - 1), 30000))
  }
}
