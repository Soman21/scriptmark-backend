// The vision look before marking: calculation heavy parts and parts that
// may be answered with a drawing or a table are looked at from the page
// images, because OCR mangles maths, cannot read a drawing and mixes a
// table's columns.
//
// The Groq vision model takes at most 3 images per request. Before, every
// page of the script was sent in one request, so any script longer than 3
// pages was refused (400) and the part was marked from the OCR text alone.
// Now the pages where the part is answered are found from the page text
// and only those are sent, 3 at a time. When the part cannot be found in
// the text, every page is still looked at, 3 pages per request, so no page
// is left out.

import { needsDiagramLook, capUnlabelledDrawing, bestTotal } from './markingPoints.js'
import { PAGE_BREAK } from './trimScriptText.js'

export const VISION_MAX_IMAGES = Math.max(1, Number(process.env.GROQ_VISION_MAX_IMAGES) || 3)
export const NO_LABELS = 'No labels.'

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const subOf = (q) => String(q?.subLabel || '').replace(/[()\s.]/g, '').toLowerCase()

// Line starts such as "1a", "1(a)", "1 (a)", "Q1a", "Question 1 (a)".
function partPattern(number, sub) {
  return new RegExp(`^\\s*(?:q(?:uestion)?\\s*(?:no\\.?\\s*)?)?${esc(number)}\\s*[.(]?\\s*${esc(sub)}(?![a-z0-9])`, 'im')
}

// Start of the whole question: "Q1", "Question 1", "No 1", or any lettered
// or numbered part of it ("1a", "1(i)"). A bare "1." is left out, because
// students number the points inside an answer the same way.
function questionPattern(number) {
  return new RegExp(
    `^\\s*(?:(?:q(?:uestion)?|no)\\s*\\.?\\s*${esc(number)}(?!\\d)|${esc(number)}\\s*[.(]?\\s*(?:[a-h]|i{1,3}|iv|vi{0,3}|ix|x)\\s*[).:])`,
    'im'
  )
}

// A part letter alone at the start of a line, "(b)" or "b)", found after
// the question's own start.
function loneSubPattern(sub) {
  return new RegExp(`^\\s*\\(?\\s*${esc(sub)}\\s*\\)`, 'im')
}

// The first page (index) where this part is answered, or -1.
export function findPartPage(pageTexts, q) {
  const number = String(q?.number ?? '').trim()
  if (!number) return -1
  const sub = subOf(q)
  const texts = pageTexts.map((t) => String(t || ''))
  if (sub) {
    const direct = texts.findIndex((t) => partPattern(number, sub).test(t))
    if (direct >= 0) return direct
  }
  const start = texts.findIndex((t) => questionPattern(number).test(t))
  if (start < 0 || !sub) return start
  for (let i = start; i < texts.length; i++) {
    if (loneSubPattern(sub).test(texts[i])) return i
  }
  return start
}

// The groups of pages (indices) to look at, in the order to try them. Only
// pages with an image count.
export function pageWindows(pageTexts, q, imageIndexes, max = VISION_MAX_IMAGES) {
  const start = findPartPage(pageTexts, q)
  if (start >= 0) {
    const from = imageIndexes.filter((i) => i >= start).slice(0, max)
    if (from.length) return { found: true, windows: [from] }
  }
  const windows = []
  for (let i = 0; i < imageIndexes.length; i += max) windows.push(imageIndexes.slice(i, i + max))
  return { found: false, windows }
}

// Each page's text: the saved page text, or the script text split at its
// page breaks when the pages have none saved.
export function pageTextsOf(pages, ocrText = '') {
  const own = pages.map((p) => p?.ocrText || '')
  if (own.some(Boolean) || !ocrText) return own
  const parts = String(ocrText).split(PAGE_BREAK)
  return parts.length === pages.length ? parts : own
}

const pageList = (idx) => {
  const n = idx.map((i) => i + 1)
  return n.length === 1 ? `page ${n[0]}` : n.every((x, i) => i === 0 || x === n[i - 1] + 1) ? `pages ${n[0]}-${n[n.length - 1]}` : `pages ${n.join(', ')}`
}

const label = (q) => `${q.number ?? ''}${q.subLabel ? `(${String(q.subLabel).replace(/[()]/g, '')})` : ''}`

// pages: script pages in order ({ imageUrl }); pageTexts: their OCR text.
// saved: Map questionId -> { visionTranscript, diagramDescription } from
// answers already saved, reused without a new vision call.
// transcribe / describe: the groq.js vision calls (passed in for tests).
// Returns { extras, seenById } as markScript uses them. A daily limit
// error is passed on so the run pauses; any other failure leaves the OCR
// text for that part, as before.
export async function lookAtQuestions({ pages, pageTexts, questions, saved = new Map(), transcribe, describe, isDailyLimit = () => false }) {
  const extras = {}
  const seenById = new Map()
  const urls = pages.map((p) => p?.imageUrl || null)
  const imageIndexes = urls.map((u, i) => (u ? i : -1)).filter((i) => i >= 0)
  if (!imageIndexes.length) return { extras, seenById }

  for (const q of questions.filter((x) => x.isCalculationHeavy)) {
    const before = saved.get(q.id)?.visionTranscript
    if (before) {
      extras[q.id] = { ...extras[q.id], working: before }
      continue
    }
    const { found, windows } = pageWindows(pageTexts, q, imageIndexes)
    for (const idx of windows) {
      try {
        console.log(`Calculation look for question ${label(q)}: ${pageList(idx)}${found ? '' : ' (part not found in text)'}`)
        const working = await transcribe(idx.map((i) => urls[i]), { text: q.text, maxMarks: q.maxMarks })
        if (working) {
          extras[q.id] = { ...extras[q.id], working }
          break
        }
      } catch (err) {
        if (isDailyLimit(err)) throw err
        console.error(`Calculation heavy re transcription failed for question ${q.id}:`, err)
      }
    }
  }

  for (const q of questions.filter(needsDiagramLook)) {
    const before = saved.get(q.id)?.diagramDescription
    if (before) {
      const labelled = !before.startsWith(NO_LABELS)
      seenById.set(q.id, { present: true, labelled, description: labelled ? before : before.slice(NO_LABELS.length).trim() })
      extras[q.id] = { ...extras[q.id], diagram: before }
      continue
    }
    const { found, windows } = pageWindows(pageTexts, q, imageIndexes)
    for (const idx of windows) {
      try {
        console.log(`Drawing look for question ${label(q)}: ${pageList(idx)}${found ? '' : ' (part not found in text)'}`)
        const seen = await describe(idx.map((i) => urls[i]), q)
        if (!seen?.present) continue
        seenById.set(q.id, seen)
        extras[q.id] = { ...extras[q.id], diagram: seen.description }
        break
      } catch (err) {
        if (isDailyLimit(err)) throw err
        console.error(`Diagram reading failed for question ${q.id}:`, err)
      }
    }
  }
  return { extras, seenById }
}

// A drawn answer is never auto accepted: confidence is capped at medium so
// a lecturer always checks it. With labelled === false, points expecting a
// labelled drawing are capped at the attempt mark (markingPoints.js).
export function reviewDrawnAnswer(r, labelled, countBest = null) {
  const { breakdown, changed } = capUnlabelledDrawing(r.stepBreakdown, labelled)
  const out = { ...r, confidence: r.confidence === 'high' ? 'medium' : r.confidence }
  if (changed) {
    out.stepBreakdown = breakdown
    out.suggestedScore = bestTotal(breakdown.map((p) => p.awarded), countBest)
  }
  return out
}

// What is saved with the answer, so re marking reuses it.
export function diagramText(seen) {
  return seen.labelled === false ? `${NO_LABELS} ${seen.description}` : seen.description
}
