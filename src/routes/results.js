import { scriptTotal } from '../lib/scriptTotal.js'
import express from 'express'
import prisma from '../lib/prisma.js'
import { notifyIfSessionConfirmed } from '../lib/notifications.js'
import { requireAuth } from '../middleware/auth.js'
import { scoreScriptAgainstGuide, transcribeCalculationFromImage, describeDiagramFromImage, lookImageLimit, AI_DAILY_LIMIT } from '../lib/groq.js'
import { lookAtQuestions, reviewDrawnAnswer, reviewUnchecked, diagramText, pageTextsOf } from '../lib/visionLook.js'
import { markFailures, recordFailure } from '../lib/markFailure.js'
import { trimForMarking } from '../lib/trimScriptText.js'
import { trackUsage, usageSummary } from '../lib/aiUsage.js'
import { applyPointScores } from '../lib/markingPoints.js'
import { accessibleGuidesWhere, canAccessScript, canAccessSession } from '../lib/access.js'

const router = express.Router()
router.use(requireAuth)

// POST /api/results/scripts/:scriptId/score - run the LLM over a digitized script
// against a chosen marking guide, and save one ScriptAnswer per question with a
// SUGGESTED score + reasoning. Nothing here is final — see /confirm below.
router.post('/scripts/:scriptId/score', async (req, res) => {
  try {
    const { guideId } = req.body
    if (!guideId) {
      return res.status(400).json({ error: 'A marking guide must be selected before scoring.' })
    }

    const { script, session } = await canAccessScript(prisma, req.user, req.params.scriptId)
    if (!script) return res.status(404).json({ error: 'Script not found.' })
    if (!session) return res.status(403).json({ error: 'You do not have permission to mark this script.' })
    if (!script.ocrText) {
      return res.status(400).json({ error: 'This script has no extracted text yet. Reading may still be in progress.' })
    }

    const guide = await prisma.markingGuide.findFirst({
      where: { id: guideId, ...(await accessibleGuidesWhere(prisma, req.user)) },
      include: { questions: true },
    })
    if (!guide) return res.status(404).json({ error: 'Marking guide not found.' })
    if (guide.questions.length === 0) {
      return res.status(400).json({ error: 'This marking guide has no questions to score against.' })
    }

    let results
    try {
      const tracked = await trackUsage(async () => {
        // Same vision look as the marking run. A calculation or drawing seen
        // before is reused from the saved answer; a part whose look failed
        // or never ran is looked at now, on its own pages only.
        const pages = await prisma.scriptPage.findMany({ where: { scriptId: script.id }, orderBy: { pageNumber: 'asc' } })
        const before = await prisma.scriptAnswer.findMany({ where: { scriptId: script.id } })
        const { extras, seenById, unchecked } = await lookAtQuestions({
          pages,
          pageTexts: pageTextsOf(pages, script.ocrText),
          questions: guide.questions,
          saved: new Map(before.map((a) => [a.questionId, a])),
          transcribe: transcribeCalculationFromImage,
          describe: describeDiagramFromImage,
          isDailyLimit: (err) => err.code === AI_DAILY_LIMIT,
          maxImages: lookImageLimit,
        })
        const byId = new Map(guide.questions.map((q) => [q.id, q]))
        const scored = await scoreScriptAgainstGuide(trimForMarking(script.ocrText), guide.questions, { extras })
        return scored.map((r) => {
          const seen = seenById.get(r.questionId)
          const working = extras[r.questionId]?.working
          const drawn = seen ? reviewDrawnAnswer(r, seen.labelled, byId.get(r.questionId)?.countBest) : r
          const out = unchecked.has(r.questionId) ? reviewUnchecked(drawn) : drawn
          return { ...out, ...(working ? { visionTranscript: working } : {}), ...(seen ? { diagramDescription: diagramText(seen) } : {}) }
        })
      })
      results = tracked.result
      console.log(`AI use for Remark of script ${script.id}: ${usageSummary(tracked.usage)}`)
    } catch (err) {
      if (err.aiUsage) console.log(`AI use for failed Remark of script ${script.id}: ${usageSummary(err.aiUsage)}`)
      recordFailure(script.id, err)
      throw err
    }

    const savedAnswers = []
    for (const r of results) {
      const existing = await prisma.scriptAnswer.findFirst({
        where: { scriptId: script.id, questionId: r.questionId },
      })

      const answerData = {
        suggestedScore: r.suggestedScore,
        reasoning: r.reasoning,
        remark: r.remark || null,
        confidence: r.confidence || null,
        extractedText: r.answerText || script.ocrText,
        ...(r.visionTranscript ? { visionTranscript: r.visionTranscript } : {}),
        ...(r.diagramDescription ? { diagramDescription: r.diagramDescription } : {}),
      }

      const answer = existing
        ? await prisma.scriptAnswer.update({ where: { id: existing.id }, data: answerData })
        : await prisma.scriptAnswer.create({
            data: { scriptId: script.id, questionId: r.questionId, ...answerData },
          })

      savedAnswers.push(answer)
    }

    const totalSuggested = await scriptTotal(script.id)
    const hasLowConfidence = savedAnswers.some((a) => a.confidence === 'low')
    const updatedScript = await prisma.script.update({
      where: { id: script.id },
      // A script that failed earlier is marked now. Before this it kept
      // saying Needs attention after a successful Remark.
      data: {
        totalScore: totalSuggested,
        hasLowConfidenceScore: hasLowConfidence,
        ...(script.status === 'FLAGGED' || script.status === 'PENDING' || script.status === 'DIGITIZED' ? { status: 'SCORED' } : {}),
      },
    })
    markFailures.delete(script.id)

    res.json({ script: updatedScript, answers: savedAnswers, questions: guide.questions })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not score this script: ' + err.message })
  }
})

// PUT /api/results/:answerId/confirm - lecturer confirms/edits a suggested score.
// If this answer was ALREADY confirmed once before (a human or the
// auto-accept rule already decided on it), changing it again is an
// "override" and requires a reason, recorded in the audit trail below.
router.put('/:answerId/confirm', async (req, res) => {
  try {
    const { extractedText, reason, pointScores, remark } = req.body
    let { confirmedScore } = req.body

    const existing = await prisma.scriptAnswer.findUnique({
      where: { id: req.params.answerId },
      include: { question: { select: { countBest: true } } },
    })
    if (!existing) return res.status(404).json({ error: 'Answer not found.' })
    if (!(await canAccessScript(prisma, req.user, existing.scriptId)).session) {
      return res.status(403).json({ error: 'You do not have permission to confirm this score.' })
    }

    // Marked point by point: the score is the sum of the lecturer's point
    // marks (only the best ones on an "any five" question), and each is kept beside the AI's for point level agreement.
    let pointBreakdown
    if (pointScores !== undefined) {
      const applied = applyPointScores(existing.stepBreakdown, pointScores, existing.question?.countBest)
      if (applied.error) return res.status(400).json({ error: applied.error })
      pointBreakdown = applied.breakdown
      confirmedScore = applied.total
    }

    // Signing off an already confirmed (often auto accepted) score without
    // changing it is not an override, so it needs no reason.
    const isOverride = existing.confirmedAt != null && Number(confirmedScore) !== existing.confirmedScore
    if (isOverride && !reason) {
      return res.status(400).json({ error: 'A reason is required when changing a score that was already confirmed.' })
    }

    const answer = await prisma.scriptAnswer.update({
      where: { id: req.params.answerId },
      data: {
        confirmedScore: Number(confirmedScore),
        extractedText: extractedText ?? undefined,
        // The few words written beside the mark on the marked script.
        ...(typeof remark === 'string' ? { remark: remark.trim().slice(0, 120) || null } : {}),
        ...(pointBreakdown ? { stepBreakdown: pointBreakdown } : {}),
        confirmedAt: new Date(),
        autoAccepted: false, // a human just made the call, this is no longer an unreviewed auto-accept
        ...(isOverride
          ? {
              previousScore: existing.confirmedScore,
              changeReason: reason,
              changedById: req.user.id,
              changedAt: new Date(),
            }
          : {}),
      },
    })

    const total = await scriptTotal(answer.scriptId)

    const script = await prisma.script.update({
      where: { id: answer.scriptId },
      data: { totalScore: total, status: 'REVIEWED' },
    })
    await notifyIfSessionConfirmed(script.sessionId)

    res.json(answer)
  } catch (err) {
    console.error(err)
    res.status(404).json({ error: 'Answer not found.' })
  }
})

// GET /api/results/myQueue?sessionId=... - question-centric review: every
// answer assigned to the CURRENT user across all scripts in a session, so a
// lecturer can review just their own questions without opening every script.
router.get('/myQueue', async (req, res) => {
  try {
    const { sessionId } = req.query
    if (!sessionId) return res.status(400).json({ error: 'sessionId is required.' })
    if (!(await canAccessSession(prisma, req.user, sessionId))) {
      return res.status(403).json({ error: 'You do not have permission to view this session.' })
    }

    const answers = await prisma.scriptAnswer.findMany({
      where: {
        question: { assignedMarkerId: req.user.id },
        script: { sessionId },
      },
      include: {
        question: true,
        script: { select: { id: true, studentName: true, regNumber: true, studentIdentifier: true } },
      },
      orderBy: [{ question: { order: 'asc' } }, { script: { regNumber: 'asc' } }],
    })

    res.json({ answers })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load your marking queue: ' + err.message })
  }
})

// GET /api/results/transcriptionSample?sessionId=...&n=10 - answers whose
// marked text a lecturer has not checked yet, in random order, for the
// transcription check that gives WER and CER.
router.get('/transcriptionSample', async (req, res) => {
  try {
    const { sessionId } = req.query
    const n = Math.min(50, Math.max(1, Math.floor(Number(req.query.n)) || 10))
    if (!sessionId) return res.status(400).json({ error: 'sessionId is required.' })
    if (!(await canAccessSession(prisma, req.user, sessionId))) {
      return res.status(403).json({ error: 'You do not have permission to view this session.' })
    }
    const withText = { script: { sessionId }, OR: [{ extractedText: { not: null } }, { visionTranscript: { not: null } }] }
    const [pending, checked] = await Promise.all([
      prisma.scriptAnswer.findMany({
        where: { ...withText, referenceText: null },
        select: {
          id: true,
          extractedText: true,
          visionTranscript: true,
          question: { select: { number: true, subLabel: true, text: true } },
          script: { select: { studentName: true, regNumber: true, imageUrl: true, pages: { select: { imageUrl: true, pageNumber: true }, orderBy: { pageNumber: 'asc' } } } },
        },
      }),
      prisma.scriptAnswer.count({ where: { ...withText, referenceText: { not: null } } }),
    ])
    for (let i = pending.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[pending[i], pending[j]] = [pending[j], pending[i]]
    }
    res.json({
      checked,
      remaining: pending.length,
      answers: pending.slice(0, n).map((a) => ({
        id: a.id,
        question: `Q${a.question.number}${a.question.subLabel || ''}`,
        questionText: a.question.text,
        markedText: a.visionTranscript || a.extractedText,
        student: a.script.studentName || a.script.regNumber || null,
        pages: a.script.pages.length ? a.script.pages.map((p) => p.imageUrl) : [a.script.imageUrl].filter(Boolean),
      })),
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load answers to check.' })
  }
})

// PUT /api/results/:answerId/reference - body: { text }. Saves what the
// answer really says; an empty text clears it.
router.put('/:answerId/reference', async (req, res) => {
  try {
    const existing = await prisma.scriptAnswer.findUnique({ where: { id: req.params.answerId } })
    if (!existing) return res.status(404).json({ error: 'Answer not found.' })
    if (!(await canAccessScript(prisma, req.user, existing.scriptId)).session) {
      return res.status(403).json({ error: 'You do not have permission to change this answer.' })
    }
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 20000) : ''
    const updated = await prisma.scriptAnswer.update({ where: { id: existing.id }, data: { referenceText: text || null } })
    res.json({ id: updated.id, referenceText: updated.referenceText })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not save the transcription.' })
  }
})

// PUT /api/results/scripts/:scriptId/flag - flag a script for manual review
router.put('/scripts/:scriptId/flag', async (req, res) => {
  try {
    const { script, session } = await canAccessScript(prisma, req.user, req.params.scriptId)
    if (!script) return res.status(404).json({ error: 'Script not found.' })
    if (!session) return res.status(403).json({ error: 'You do not have permission to flag this script.' })
    const flagged = await prisma.script.update({
      where: { id: script.id },
      data: { status: 'FLAGGED' },
    })
    res.json(flagged)
  } catch (err) {
    res.status(404).json({ error: 'Script not found.' })
  }
})

export default router