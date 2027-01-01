import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findPartPage, pageWindows, lookAtQuestions, pageTextsOf, NO_LABELS } from '../src/lib/visionLook.js'

const pages16 = Array.from({ length: 16 }, (_, i) => ({ imageUrl: `u${i + 1}` }))
const all16 = pages16.map((_, i) => i)

test('finds the page a part starts on', () => {
  const texts = ['Name: Ada\nReg 2019', 'Q1 (a) A database is', '1. tables\n2. keys', '(b) SQL is', 'Question 2\n2a) ER diagram', 'b) normalise', '3(i) joins']
  assert.equal(findPartPage(texts, { number: '1', subLabel: 'a' }), 1)
  assert.equal(findPartPage(texts, { number: '1', subLabel: 'b' }), 3)
  assert.equal(findPartPage(texts, { number: '2', subLabel: 'a' }), 4)
  assert.equal(findPartPage(texts, { number: '2', subLabel: 'b' }), 5)
  assert.equal(findPartPage(texts, { number: '3', subLabel: '(i)' }), 6)
  assert.equal(findPartPage(texts, { number: '2', subLabel: null }), 4)
  // "2. keys" inside an answer is not the start of question 2.
  assert.equal(findPartPage(['1. tables\n2. keys'], { number: '2' }), -1)
  assert.equal(findPartPage(texts, { number: '5', subLabel: 'a' }), -1)
})

test('a found part sends its page and the next two', () => {
  const texts = all16.map((i) => (i === 9 ? '4b) diagram below' : 'words'))
  assert.deepEqual(pageWindows(texts, { number: '4', subLabel: 'b' }, all16), { found: true, windows: [[9, 10, 11]] })
  // Near the end there are fewer pages left.
  const end = all16.map((i) => (i === 15 ? '4b)' : ''))
  assert.deepEqual(pageWindows(end, { number: '4', subLabel: 'b' }, all16).windows, [[15]])
})

test('a part not found in the text looks at every page, 3 at a time', () => {
  const { found, windows } = pageWindows(all16.map(() => ''), { number: '4', subLabel: 'b' }, all16)
  assert.equal(found, false)
  assert.equal(windows.length, 6)
  assert.ok(windows.every((w) => w.length <= 3))
  assert.deepEqual(windows.flat(), all16)
})

test('no request has more than 3 images, and the look stops once the drawing is seen', async () => {
  const sent = []
  const describe = async (urls) => {
    sent.push(urls)
    return urls.includes('u8') ? { present: true, labelled: true, description: 'ER diagram' } : { present: false }
  }
  const q = { id: 'q', number: '4', subLabel: 'b', text: 'Draw an ER diagram', steps: [] }
  const { extras, seenById } = await lookAtQuestions({ pages: pages16, pageTexts: all16.map(() => ''), questions: [q], describe, transcribe: async () => null })
  assert.ok(sent.every((u) => u.length <= 3))
  assert.deepEqual(sent, [['u1', 'u2', 'u3'], ['u4', 'u5', 'u6'], ['u7', 'u8', 'u9']])
  assert.equal(extras.q.diagram, 'ER diagram')
  assert.equal(seenById.get('q').labelled, true)
})

test('calculation look uses the part pages only', async () => {
  const sent = []
  const texts = all16.map((i) => (i === 4 ? 'Q3a) V = IR' : ''))
  const q = { id: 'c', number: '3', subLabel: 'a', text: 'Calculate', isCalculationHeavy: true }
  const { extras } = await lookAtQuestions({
    pages: pages16, pageTexts: texts, questions: [q],
    transcribe: async (urls) => { sent.push(urls); return 'V = 2 x 3 = 6' },
    describe: async () => null,
  })
  assert.deepEqual(sent, [['u5', 'u6', 'u7']])
  assert.equal(extras.c.working, 'V = 2 x 3 = 6')
})

test('saved looks are reused without a vision call', async () => {
  let calls = 0
  const count = async () => { calls++; return null }
  const qs = [
    { id: 'c', number: '1', isCalculationHeavy: true, text: 'Calculate' },
    { id: 'd', number: '2', text: 'Draw a block diagram', steps: [] },
  ]
  const saved = new Map([['c', { visionTranscript: 'x = 1' }], ['d', { diagramDescription: `${NO_LABELS} boxes` }]])
  const { extras, seenById } = await lookAtQuestions({ pages: pages16, pageTexts: [], questions: qs, saved, transcribe: count, describe: count })
  assert.equal(calls, 0)
  assert.equal(extras.c.working, 'x = 1')
  assert.equal(seenById.get('d').labelled, false)
  assert.equal(seenById.get('d').description, 'boxes')
})

test('a daily limit is passed on, other failures leave the OCR text', async () => {
  const q = { id: 'd', number: '2', text: 'Draw a block diagram', steps: [] }
  const daily = Object.assign(new Error('day'), { code: 'AI_DAILY_LIMIT' })
  await assert.rejects(
    lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q], transcribe: async () => null, describe: async () => { throw daily }, isDailyLimit: (e) => e.code === 'AI_DAILY_LIMIT' }),
    (e) => e === daily
  )
  const { extras } = await lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q], transcribe: async () => null, describe: async () => { throw new Error('x') } })
  assert.equal(extras.d, undefined)
})

test('page texts fall back to the script text split at page breaks', () => {
  const pages = [{}, {}]
  assert.deepEqual(pageTextsOf(pages, 'one\n\n--- page break ---\n\ntwo'), ['one', 'two'])
  assert.deepEqual(pageTextsOf([{ ocrText: 'a' }, { ocrText: '' }], 'x'), ['a', ''])
})

test('a failed look marks the part unchecked; looked but not there does not', async () => {
  const q = { id: 'd', number: '2', text: 'Draw a block diagram', steps: [] }
  const c = { id: 'c', number: '3', text: 'Calculate', isCalculationHeavy: true }
  const failed = await lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q, c], transcribe: async () => null, describe: async () => null })
  assert.deepEqual([...failed.unchecked].sort(), ['c', 'd'])
  const none = await lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q, c], transcribe: async () => '', describe: async () => ({ present: false }) })
  assert.equal(none.unchecked.size, 0)
  // One group failed, a later one found it: checked.
  let n = 0
  const later = await lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q], transcribe: async () => '', describe: async () => (++n === 1 ? null : { present: true, labelled: true, description: 'x' }) })
  assert.equal(later.unchecked.size, 0)
})

test('an unchecked part goes to review with a note', async () => {
  const { reviewUnchecked, NOT_CHECKED } = await import('../src/lib/visionLook.js')
  const r = reviewUnchecked({ confidence: 'high', reasoning: 'Good answer.' })
  assert.equal(r.confidence, 'low')
  assert.equal(r.reasoning, `Good answer. (${NOT_CHECKED})`)
  assert.equal(reviewUnchecked(r).reasoning, r.reasoning)
})

test('scanning covers every page with the limit given', async () => {
  const sent = []
  const q = { id: 'd', number: '9', text: 'Draw a block diagram', steps: [] }
  await lookAtQuestions({ pages: pages16, pageTexts: [], questions: [q], transcribe: async () => '', describe: async (u) => { sent.push(u); return { present: false } }, maxImages: () => 8 })
  assert.deepEqual(sent.map((u) => u.length), [8, 8])
  assert.equal(sent.flat().length, 16)
})
