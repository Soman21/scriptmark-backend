import { scriptTotal } from '../lib/scriptTotal.js'
import express from 'express'
import { fileUpload } from '../lib/upload.js'
import ExcelJS from 'exceljs'
import prisma from '../lib/prisma.js'
import { notify, sessionManagerIds } from '../lib/notifications.js'
import { logActivity } from '../lib/activity.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { uploadScriptImage } from '../lib/supabaseStorage.js'
import { extractTextFromImage, pagesByModel } from '../lib/vision.js'
import { extractTextFromDocument } from '../lib/docParse.js'
import { trimForMarking, trimSummary } from '../lib/trimScriptText.js'
import { withDuplicateFlags, findDuplicates } from '../lib/duplicates.js'
import { resultRow, RESULT_COLUMNS } from '../lib/resultRows.js'
import { writeResultsPdf } from '../lib/pdfExport.js'
import { extractStudentInfo, scoreScriptAgainstGuide, transcribeCalculationFromImage, describeDiagramFromImage, parseClassList, AI_DAILY_LIMIT } from '../lib/groq.js'
import { checkGuideTotals, needsDiagramLook, capUnlabelledDrawing, bestTotal } from '../lib/markingPoints.js'
import { mapLimit } from '../lib/mapLimit.js'
import { trackUsage, usageSummary } from '../lib/aiUsage.js'
import { matchRegNumber, mergeClassListEntries, normalizeRegNumber, findUnresolvedScripts } from '../lib/roster.js'
import { computeSessionAnalytics } from '../lib/analytics.js'
import { courseDetailsToFill } from '../lib/frontPage.js'
import { loadEvaluationRows, buildEvaluationReport, evaluationCsv } from '../lib/evaluation.js'
import { loadCohortReport, loadSessionComparison } from '../lib/cohort.js'
import { accessibleSessionsWhere, canManageSession } from '../lib/access.js'
import { teamCheck } from '../lib/teamCheck.js'
import { pageImages, PAGE_MIME_TYPE } from '../lib/pdfSplit.js'
import { markFailures, recordFailure } from '../lib/markFailure.js'
import { greyPages, scoreAgainstCover, coverThreshold, groupsFromScores } from '../lib/coverDetect.js'
import { sendEmail } from '../lib/email.js'
import jwt from 'jsonwebtoken'

// Page fields sent to the browser. ocrLines (where each line sits on the
// page, about 10 KB a page) stays on the server, where the marked script is
// drawn; a session of 150 scripts would otherwise send megabytes more.
const PAGE_FIELDS = { id: true, scriptId: true, pageNumber: true, imageUrl: true, ocrText: true, ocrConfidence: true, createdAt: true }

const router = express.Router()
// GET /api/sessions/approveByLink and /denyByLink - the one-click buttons in
// the request-notification email. Deliberately placed BEFORE requireAuth
// below: whoever clicks these has no login session, the signed token itself
// (checked inside) is what authorizes the action, not a cookie or header.
router.get('/approveByLink', async (req, res) => {
  await handleActionByLink(req, res, 'approve')
})

router.get('/denyByLink', async (req, res) => {
  await handleActionByLink(req, res, 'deny')
})

async function handleActionByLink(req, res, expectedAction) {
  const linkPage = (title, message, ok) => `
    <html><body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center;">
      <h2 style="color:${ok ? '#059669' : '#e11d48'};">${title}</h2>
      <p style="color:#475569;">${message}</p>
    </body></html>`

  try {
    const { token } = req.query
    if (!token) return res.status(400).send(linkPage('Missing link', 'This link is incomplete.', false))

    let payload
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET)
    } catch {
      return res.status(400).send(linkPage('Link expired', 'This link has expired or is no longer valid. Open Claim Questions in the app instead.', false))
    }
    if (payload.action !== expectedAction) {
      return res.status(400).send(linkPage('Invalid link', 'This link is not valid for this action.', false))
    }

    const session = await prisma.markingSession.findUnique({ where: { id: payload.sessionId } })
    if (!session) return res.status(404).send(linkPage('Session not found', 'This session no longer exists.', false))

    const marker = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: payload.userId } },
    })
    if (!marker || marker.status !== 'PENDING') {
      return res.status(400).send(linkPage('Already handled', 'This request has already been decided, or no longer exists.', false))
    }

    if (expectedAction === 'approve') {
      await approveMarkerCore(session, payload.userId)
      res.send(linkPage('Access granted', `They've been added to ${session.title} and notified by email.`, true))
    } else {
      await denyMarkerCore(session, payload.userId)
      res.send(linkPage('Request denied', `They've been notified by email.`, true))
    }
  } catch (err) {
    console.error(err)
    res.status(500).send(linkPage('Something went wrong', err.message, false))
  }
}

router.use(requireAuth)

// Short, human-typeable join code (uppercase letters and digits, no
// ambiguous characters like 0/O or 1/I), regenerated on collision.
async function generateUniqueJoinCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  for (let attempt = 0; attempt < 10; attempt++) {
    let code = ''
    for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)]
    const existing = await prisma.markingSession.findUnique({ where: { joinCode: code } })
    if (!existing) return code
  }
  throw new Error('Could not generate a unique join code, please try again.')
}

// Gives a session without a join code a new one. Two people opening the
// same old session at once could both try; the unique index on joinCode and
// the `joinCode: null` condition mean only the first write lands, and the
// second simply reads back the code the first one saved.
async function assignJoinCode(sessionId) {
  const code = await generateUniqueJoinCode()
  await prisma.markingSession.updateMany({ where: { id: sessionId, joinCode: null }, data: { joinCode: code } })
  const fresh = await prisma.markingSession.findUnique({ where: { id: sessionId }, select: { joinCode: true } })
  return fresh.joinCode
}

// Shared by every /:id/... route below: Lecturers can only reach their own
// sessions, Reviewers and Admins can reach any session. Attaches the loaded
// session to req.markingSession so routes don't have to re-fetch it.
async function requireSessionAccess(req, res, next) {
  const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
  if (!session) return res.status(404).json({ error: 'Session not found.' })
  if (req.user.role === 'LECTURER' && session.createdById !== req.user.id) {
    return res.status(403).json({ error: 'You do not have permission to access this session.' })
  }
  req.markingSession = session
  next()
}

const upload = fileUpload(10)

// A multi page PDF is bigger than a single page image. 60 MB is about 18
// scripts of 8 pages from a phone scanner. Splitting renders one page at a
// time, so a 60 MB, 144 page PDF peaked at about 340 MB of memory, inside
// the 512 MB of Render's free server.
const uploadPdf = fileUpload(60)

// Batch upload keeps 25 MB a file: up to 10 files arrive in one request and
// all sit in memory together, so 50 MB each could pass Render's 512 MB.
const uploadBatch = fileUpload(25)

// GET /api/sessions/lecturers - list Lecturer/Admin users, for the marker
// selection dropdowns when creating a session or assigning questions. Must
// stay ABOVE any /:id route below, or Express would treat "lecturers" as an
// :id value instead.
router.get('/lecturers', requireRole('LECTURER', 'ADMIN'), async (req, res) => {
  const lecturers = await prisma.user.findMany({
    where: { role: { in: ['LECTURER', 'ADMIN'] } },
    select: { id: true, name: true, email: true, role: true },
    orderBy: { name: 'asc' },
  })
  res.json(lecturers)
})

// POST /api/sessions/join - a lecturer enters a session's join code to be
// added as one of its markers, no Coordinator approval step needed, the
// code itself is the access control. Must also stay ABOVE any /:id route.
// Emails the Coordinator and every Full-access marker that someone needs a
// decision on their access. Used both for a brand new request, and for a
// previously-revoked person trying to get back in via the join code.
async function notifySessionManagers(req, session, requester) {
  const managers = await prisma.sessionMarker.findMany({
    where: { sessionId: session.id, status: 'APPROVED', accessLevel: 'FULL' },
    include: { user: { select: { email: true, name: true } } },
  })
  const coordinator = await prisma.user.findUnique({ where: { id: session.createdById } })
  const recipients = new Map()
  if (coordinator) recipients.set(coordinator.email, coordinator.name)
  managers.forEach((m) => recipients.set(m.user.email, m.user.name))

  const baseUrl = `${req.protocol}://${req.get('host')}`
  // Short-lived, single-purpose tokens: possessing the link IS the
  // authorization for exactly this one decision, nothing else. They expire
  // in 7 days, matching how long a request realistically stays relevant.
  const approveToken = jwt.sign({ action: 'approve', sessionId: session.id, userId: requester.id }, process.env.JWT_SECRET, { expiresIn: '7d' })
  const denyToken = jwt.sign({ action: 'deny', sessionId: session.id, userId: requester.id }, process.env.JWT_SECRET, { expiresIn: '7d' })
  const approveUrl = `${baseUrl}/api/sessions/approveByLink?token=${approveToken}`
  const denyUrl = `${baseUrl}/api/sessions/denyByLink?token=${denyToken}`

  await notify(await sessionManagerIds(session), {
    type: 'JOIN_REQUEST',
    sessionId: session.id,
    actorId: requester.id,
    text: `${requester.name} asked to join ${session.courseCode || session.title}`,
  })

  for (const [email, name] of recipients) {
    sendEmail({
      to: email,
      subject: `${requester.name} wants to join ${session.title}`,
      html: `<p>Hi ${name},</p><p>${requester.name} (${requester.email}) has requested to join <strong>${session.title}</strong> as a marker on ScriptMark.</p><p style="margin:20px 0;"><a href="${approveUrl}" style="background:#1F5FAD;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:bold;margin-right:10px;">Grant Access</a><a href="${denyUrl}" style="background:#f1f5f9;color:#475569;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:bold;">Deny</a></p><p>Or open Claim Questions in the session to review it there instead.</p>`,
    }).catch((err) => console.error('Request notification email failed:', err))
  }
}

router.post('/join', requireRole('LECTURER', 'REVIEWER', 'ADMIN'), async (req, res) => {
  try {
    const { code } = req.body
    if (!code || !code.trim()) {
      return res.status(400).json({ error: 'Enter a join code.' })
    }

    const session = await prisma.markingSession.findUnique({ where: { joinCode: code.trim().toUpperCase() } })
    if (!session) {
      return res.status(404).json({ error: 'No session found with that code. Check it and try again.' })
    }

    const existing = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })

    if (existing?.status === 'REVOKED') {
      // The code alone can't undo a revoke. This routes them back through
      // approval instead of letting them straight back in.
      await prisma.sessionMarker.update({
        where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
        data: { status: 'PENDING' },
      })
      const requester = await prisma.user.findUnique({ where: { id: req.user.id } })
      await notifySessionManagers(req, session, requester)
      return res.status(403).json({
        error: 'Your access to this session was previously revoked. A new request has been sent to the Coordinator for review.',
      })
    }

    if (existing?.status === 'PENDING') {
      return res.status(403).json({ error: 'Your request to join this session is still awaiting approval.' })
    }

    try {
      await prisma.sessionMarker.upsert({
        where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
        update: {},
        create: { sessionId: session.id, userId: req.user.id, status: 'APPROVED', accessLevel: 'LIMITED' },
      })
    } catch (err) {
      // Two join requests at once (a double tap, or the join link opening
      // twice): the other one already added this lecturer, which is fine.
      if (err.code !== 'P2002') throw err
    }

    if (!existing) {
      const joiner = await prisma.user.findUnique({ where: { id: req.user.id }, select: { name: true } })
      await notify(
        (await sessionManagerIds(session)).filter((id) => id !== req.user.id),
        { type: 'JOINED', sessionId: session.id, actorId: req.user.id, text: `${joiner?.name || 'A lecturer'} joined ${session.courseCode || session.title}` }
      )
      await logActivity({ type: 'LECTURER_JOINED', actor: req.user, sessionId: session.id, text: `${req.user.name} joined ${session.title} with the code` })
    }

    res.json({ id: session.id, title: session.title })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not join this session: ' + err.message })
  }
})

// GET /api/sessions/browsable - ACTIVE sessions the current user is not
// already a marker on, for the "Request Access" flow when they don't have
// a join code. Must stay ABOVE any /:id route below.
// GET /api/sessions/cohort/compare - every session the user can see, side by
// side (mean, spread, pass rate), for comparing courses and semesters.
router.get('/cohort/compare', async (req, res) => {
  try {
    const where = await accessibleSessionsWhere(prisma, req.user)
    res.json(await loadSessionComparison(where))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not compare sessions.' })
  }
})

router.get('/browsable', requireRole('LECTURER', 'REVIEWER', 'ADMIN'), async (req, res) => {
  const myMemberships = await prisma.sessionMarker.findMany({
    where: { userId: req.user.id },
    select: { sessionId: true },
  })
  const excludeIds = myMemberships.map((m) => m.sessionId)

  const sessions = await prisma.markingSession.findMany({
    where: { status: 'ACTIVE', id: { notIn: excludeIds } },
    select: { id: true, title: true, courseCode: true, createdBy: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  })
  res.json(sessions)
})

router.get('/', async (req, res) => {
  // Visibility is based on actual membership now, not role: you see a
  // session if you created it or you're an approved marker on it. Only
  // Admin sees everything unconditionally.
  let where = {}
  if (req.user.role !== 'ADMIN') {
    const memberships = await prisma.sessionMarker.findMany({
      where: { userId: req.user.id, status: 'APPROVED' },
      select: { sessionId: true },
    })
    where = { OR: [{ createdById: req.user.id }, { id: { in: memberships.map((m) => m.sessionId) } }] }
  }
  const sessions = await prisma.markingSession.findMany({
    where,
    include: {
      guide: { select: { title: true } },
      _count: { select: { scripts: true } },
    },
    orderBy: { createdAt: 'desc' },
  })
  res.json(sessions)
})

router.post('/', requireRole('LECTURER', 'ADMIN'), async (req, res) => {
  try {
    const {
      title,
      guideId,
      department,
      faculty,
      courseCode,
      examinationType,
      academicSession,
      semester,
      autoAcceptHighConfidence,
    } = req.body
    if (!title) return res.status(400).json({ error: 'A session title is required.' })

    const joinCode = await generateUniqueJoinCode()

    const session = await prisma.markingSession.create({
      data: {
        title,
        guideId: guideId || null,
        department: department || null,
        faculty: faculty || null,
        courseCode: courseCode || null,
        examinationType: examinationType || null,
        academicSession: academicSession || null,
        semester: semester || null,
        autoAcceptHighConfidence: autoAcceptHighConfidence !== false, // default true
        createdById: req.user.id,
        status: 'ACTIVE',
        joinCode,
        // Whoever creates the session is its de facto Coordinator, and is
        // automatically its first marker too. Other lecturers join later
        // themselves using the join code, rather than being picked here.
        markers: { create: [{ userId: req.user.id, status: 'APPROVED', accessLevel: 'FULL' }] },
      },
      include: { markers: { include: { user: { select: { id: true, name: true, email: true } } } } },
    })
    await logActivity({ type: 'SESSION_CREATED', actor: req.user, sessionId: session.id, text: `${req.user.name} created ${session.title}` })
    res.status(201).json(session)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not create marking session.' })
  }
})

router.get('/:id', async (req, res) => {
  const session = await prisma.markingSession.findUnique({
    where: { id: req.params.id },
    include: { guide: { include: { questions: { orderBy: { order: 'asc' } } } } },
  })
  if (!session) return res.status(404).json({ error: 'Session not found.' })

  const isCreator = session.createdById === req.user.id
  let myMembership = null
  if (req.user.role !== 'ADMIN' && !isCreator) {
    myMembership = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })
    if (!myMembership || myMembership.status !== 'APPROVED') {
      return res.status(403).json({ error: 'You do not have permission to view this session.' })
    }
  }

  const accessLevel = isCreator || req.user.role === 'ADMIN' ? 'FULL' : myMembership.accessLevel

  // Sessions made before join codes existed have none, which hid Add
  // lecturers on them. The first time someone who can add lecturers opens
  // such a session, it gets a code, so every session ends up with one
  // without a separate database script.
  if (!session.joinCode && accessLevel === 'FULL') {
    session.joinCode = await assignJoinCode(session.id)
  }

  // Tells the frontend what this specific user can do in this specific
  // session, so the workspace tab bar can be built from real membership
  // rather than the user's global account role (a LECTURER account is not
  // automatically the coordinator of every session they can see).
  res.json({ ...session, isCreator, accessLevel })
})

router.put('/:id', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    const {
      title,
      department,
      faculty,
      guideId,
      courseCode,
      examinationType,
      academicSession,
      semester,
      autoAcceptHighConfidence,
    } = req.body
    const session = await prisma.markingSession.update({
      where: { id: req.params.id },
      data: {
        ...(title !== undefined ? { title } : {}),
        ...(department !== undefined ? { department } : {}),
        ...(faculty !== undefined ? { faculty } : {}),
        ...(guideId !== undefined ? { guideId } : {}),
        ...(courseCode !== undefined ? { courseCode } : {}),
        ...(examinationType !== undefined ? { examinationType } : {}),
        ...(academicSession !== undefined ? { academicSession } : {}),
        ...(semester !== undefined ? { semester } : {}),
        ...(autoAcceptHighConfidence !== undefined ? { autoAcceptHighConfidence } : {}),
      },
    })
    res.json(session)
  } catch (err) {
    res.status(404).json({ error: 'Session not found.' })
  }
})

// GET /api/sessions/:id/markers - the lecturers currently attached to this
// session, for populating "Assigned Marker" dropdowns in the guide builder.
// GET /api/sessions/:id/markers - APPROVED markers only, with their access
// level, for the Claim Questions page and marker management.
router.get('/:id/markers', requireMembership, async (req, res) => {
  const markers = await prisma.sessionMarker.findMany({
    where: { sessionId: req.params.id, status: 'APPROVED' },
    include: { user: { select: { id: true, name: true, email: true } } },
  })
  res.json(markers.map((m) => ({ ...m.user, accessLevel: m.accessLevel })))
})

// Whether userId can manage this session's membership: its Coordinator, an
// Admin, or any of its own APPROVED Full-access markers.
function canManageMarkers(session, userId, userRole) {
  return canManageSession(prisma, session, { id: userId, role: userRole })
}

// Gate for any /:id/... route that should only be reachable by people who
// actually belong to that session: its creator, an Admin, or an APPROVED
// marker on it. Deliberately NOT applied to /:id/requestAccess, since a
// non-member asking to join is the entire point of that route.
async function requireMembership(req, res, next) {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (req.user.role === 'ADMIN' || session.createdById === req.user.id) {
      req.markingSession = session
      return next()
    }
    const membership = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })
    if (!membership || membership.status !== 'APPROVED') {
      return res.status(403).json({ error: 'You do not have permission to access this session.' })
    }
    req.markingSession = session
    next()
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not verify session access: ' + err.message })
  }
}

// Same idea, for routes keyed by :scriptId instead of a session :id — looks
// up the script's session first, then applies the same membership check.
async function requireScriptMembership(req, res, next) {
  try {
    const script = await prisma.script.findUnique({ where: { id: req.params.scriptId } })
    if (!script) return res.status(404).json({ error: 'Script not found.' })
    const session = await prisma.markingSession.findUnique({ where: { id: script.sessionId } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (req.user.role === 'ADMIN' || session.createdById === req.user.id) {
      req.markingSession = session
      req.script = script
      return next()
    }
    const membership = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })
    if (!membership || membership.status !== 'APPROVED') {
      return res.status(403).json({ error: 'You do not have permission to access this script.' })
    }
    req.markingSession = session
    req.script = script
    next()
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not verify session access: ' + err.message })
  }
}

// GET /api/sessions/browsable - ACTIVE sessions the current user is not
// already a marker on, for the "Request Access" flow when they don't have
// a join code.
// POST /api/sessions/:id/requestAccess - ask to join a session without a
// code. Sits PENDING until the Coordinator or a Full-access marker decides.
router.post('/:id/requestAccess', requireRole('LECTURER', 'REVIEWER', 'ADMIN'), async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })

    const existing = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })
    if (existing && existing.status !== 'REVOKED') {
      return res.status(400).json({
        error: existing.status === 'PENDING' ? 'You already have a pending request for this session.' : 'You already have access to this session.',
      })
    }

    if (existing?.status === 'REVOKED') {
      await prisma.sessionMarker.update({
        where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
        data: { status: 'PENDING' },
      })
    } else {
      await prisma.sessionMarker.create({
        data: { sessionId: session.id, userId: req.user.id, status: 'PENDING', accessLevel: 'LIMITED' },
      })
    }

    // Tell whoever can actually approve this, since otherwise a request just
    // sits invisible until someone happens to open Claim Questions.
    const requester = await prisma.user.findUnique({ where: { id: req.user.id } })
    await notifySessionManagers(req, session, requester)

    res.status(201).json({ message: 'Request sent. The Coordinator will review it.' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not send that request: ' + err.message })
  }
})

// GET /api/sessions/:id/pendingRequests - who's waiting to be let in.
router.get('/:id/pendingRequests', async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'You do not have permission to view this.' })
    }

    const pending = await prisma.sessionMarker.findMany({
      where: { sessionId: session.id, status: 'PENDING' },
      include: { user: { select: { id: true, name: true, email: true } } },
    })
    res.json(pending.map((m) => m.user))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load pending requests: ' + err.message })
  }
})

// PUT /api/sessions/:id/markers/:userId/approve
async function approveMarkerCore(session, userId, approverName) {
  await prisma.sessionMarker.update({
    where: { sessionId_userId: { sessionId: session.id, userId } },
    data: { status: 'APPROVED' },
  })
  await notify([userId], {
    type: 'REQUEST_APPROVED',
    sessionId: session.id,
    text: `Added to ${session.courseCode || session.title}${approverName ? ` by ${approverName}` : ''}`,
  })
  const requester = await prisma.user.findUnique({ where: { id: userId } })
  await logActivity({
    type: 'LECTURER_JOINED',
    actor: requester,
    sessionId: session.id,
    text: `${requester?.name || 'A lecturer'} was added to ${session.title}${approverName ? ` by ${approverName}` : ''}`,
  })
  if (requester) {
    sendEmail({
      to: requester.email,
      subject: `You've been added to ${session.title}`,
      html: `<p>Hi ${requester.name},</p><p>Your request to join <strong>${session.title}</strong> on ScriptMark has been approved. You can now claim questions to mark.</p>`,
    }).catch((err) => console.error('Approval email failed:', err))
  }
}

async function denyMarkerCore(session, userId) {
  const requester = await prisma.user.findUnique({ where: { id: userId } })
  await prisma.sessionMarker.delete({
    where: { sessionId_userId: { sessionId: session.id, userId } },
  })
  await notify([userId], {
    type: 'REQUEST_DECLINED',
    sessionId: session.id,
    text: `Your request to join ${session.courseCode || session.title} was declined`,
  })
  if (requester) {
    sendEmail({
      to: requester.email,
      subject: `Your request to join ${session.title} was declined`,
      html: `<p>Hi ${requester.name},</p><p>Your request to join <strong>${session.title}</strong> on ScriptMark was not approved. You can reach out to the Coordinator directly if you think this was a mistake.</p>`,
    }).catch((err) => console.error('Denial email failed:', err))
  }
}

router.put('/:id/markers/:userId/approve', async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'You do not have permission to approve markers.' })
    }

    await approveMarkerCore(session, req.params.userId, req.user.name)
    res.json({ message: 'Approved.' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not approve this request: ' + err.message })
  }
})

// PUT /api/sessions/:id/markers/:userId/deny
router.put('/:id/markers/:userId/deny', async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'You do not have permission to deny markers.' })
    }

    await denyMarkerCore(session, req.params.userId)
    res.json({ message: 'Denied.' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not deny this request: ' + err.message })
  }
})

// PUT /api/sessions/:id/markers/:userId/accessLevel - body: { accessLevel: 'LIMITED' | 'FULL' }
router.put('/:id/markers/:userId/accessLevel', async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'You do not have permission to change access levels.' })
    }

    const { accessLevel } = req.body
    if (!['LIMITED', 'FULL'].includes(accessLevel)) {
      return res.status(400).json({ error: 'accessLevel must be LIMITED or FULL.' })
    }

    await prisma.sessionMarker.update({
      where: { sessionId_userId: { sessionId: session.id, userId: req.params.userId } },
      data: { accessLevel },
    })
    res.json({ message: 'Access level updated.' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not update access level: ' + err.message })
  }
})

// DELETE /api/sessions/:id/markers/:userId - revoke access. Kept to the
// Coordinator or an Admin specifically, not every Full-access marker, since
// removing someone is a bigger call than granting them more access.
router.delete('/:id/markers/:userId', requireRole('LECTURER', 'ADMIN'), async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (req.user.role === 'LECTURER' && session.createdById !== req.user.id) {
      return res.status(403).json({ error: 'Only this session\'s Coordinator or an Admin can revoke access.' })
    }
    if (req.params.userId === session.createdById) {
      return res.status(400).json({ error: 'The Coordinator cannot be removed from their own session.' })
    }

    // Marked REVOKED rather than deleted, so the fact this person was
    // removed persists. If they try the join code again, /join checks for
    // this and routes them back through approval instead of letting them
    // straight back in.
    await prisma.sessionMarker.update({
      where: { sessionId_userId: { sessionId: session.id, userId: req.params.userId } },
      data: { status: 'REVOKED' },
    })
    // Their claimed questions go back to unclaimed, so someone else can
    // pick them up instead of them staying locked to a person with no access.
    const released = session.guideId
      ? await prisma.question.updateMany({
          where: { guideId: session.guideId, assignedMarkerId: req.params.userId },
          data: { assignedMarkerId: null },
        })
      : { count: 0 }
    res.json({ message: 'Access revoked.', releasedQuestions: released.count })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not revoke access: ' + err.message })
  }
})

// POST /api/sessions/:id/inviteByEmail - emails the join code directly to
// someone the Coordinator (or a Full-access marker) already has in mind,
// rather than requiring them to copy and share the code manually elsewhere.
// body: { email }
router.post('/:id/inviteByEmail', async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'You do not have permission to invite markers to this session.' })
    }

    const { email } = req.body
    if (!email || !email.trim()) {
      return res.status(400).json({ error: 'Enter an email address to invite.' })
    }

    const inviter = await prisma.user.findUnique({ where: { id: req.user.id } })
    // The link signs them in (or up) and joins in one step; the code is the fallback.
    const appUrl = (process.env.FRONTEND_URL || '').replace(/\/$/, '')
    const joinLink = appUrl
      ? `<p><a href="${appUrl}/join/${session.joinCode}" style="display:inline-block;background:#1F5FAD;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600;">Join the session</a></p><p>Or sign in and enter this join code:</p>`
      : `<p>If you don't have an account yet, sign up first, then log in and use this join code:</p>`

    await sendEmail({
      to: email.trim(),
      subject: `You've been invited to mark ${session.title} on ScriptMark`,
      html: `<p>Hi,</p><p>${inviter.name} has invited you to help mark <strong>${session.title}</strong>${session.courseCode ? ` (${session.courseCode})` : ''} on ScriptMark.</p>${joinLink}<p style="font-size:28px;font-weight:bold;letter-spacing:4px;">${session.joinCode}</p><p>Once you're in, you can claim which questions you'll be marking.</p>`,
    })

    res.json({ message: 'Invite sent.' })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not send that invite: ' + err.message })
  }
})

router.get('/scripts/:scriptId', requireScriptMembership, async (req, res) => {
  const script = await prisma.script.findUnique({
    where: { id: req.params.scriptId },
    include: {
      pages: { orderBy: { pageNumber: 'asc' }, select: PAGE_FIELDS },
      answers: { include: { question: true }, orderBy: { question: { order: 'asc' } } },
      session: { select: { guide: { select: { answerRule: true } } } },
    },
  })
  if (!script) return res.status(404).json({ error: 'Script not found.' })
  // The guide's answer rule, so Results counts only the questions allowed.
  const { session, ...rest } = script
  res.json({ ...rest, answerRule: session?.guide?.answerRule || null })
})

router.put('/scripts/:scriptId/studentInfo', requireRole('LECTURER', 'ADMIN'), requireScriptMembership, async (req, res) => {
  try {
    const regNumber = typeof req.body.regNumber === 'string' ? req.body.regNumber.trim() : ''
    let studentName = typeof req.body.studentName === 'string' ? req.body.studentName.trim() : ''
    // A corrected reg number is matched to the class list again, so the
    // script picks up the student's name and roster link. The typed reg
    // number is kept as typed.
    let classListEntryId = null
    const match = regNumber ? matchRegNumber(regNumber, req.markingSession.classList) : null
    if (match) {
      classListEntryId = match.entry.id
      if (!studentName) studentName = match.entry.name || ''
    }
    const identifier = [studentName, regNumber].filter(Boolean).join(', ') || null
    const script = await prisma.script.update({
      where: { id: req.params.scriptId },
      data: {
        studentName: studentName || null,
        regNumber: regNumber || null,
        studentIdentifier: identifier,
        classListEntryId,
      },
    })
    res.json({ ...script, duplicates: await findDuplicates(prisma, script) })
  } catch (err) {
    res.status(404).json({ error: 'Script not found.' })
  }
})

router.get('/:id/scripts', requireMembership, async (req, res) => {
  const scripts = await prisma.script.findMany({
    where: { sessionId: req.params.id },
    include: {
      answers: { include: { question: true }, orderBy: { question: { order: 'asc' } } },
      pages: { orderBy: { pageNumber: 'asc' }, select: PAGE_FIELDS },
    },
    orderBy: { uploadedAt: 'asc' },
  })
  const session = await prisma.markingSession.findUnique({ where: { id: req.params.id }, select: { guide: { select: { answerRule: true } } } })
  const answerRule = session?.guide?.answerRule || null
  res.json(withDuplicateFlags(scripts).map((s) => ({ ...s, answerRule })))
})

// POST /api/sessions/:id/scripts - upload a page of a script.
// studentName/regNumber are OPTIONAL when starting a new script — if left blank,
// the system tries to read them automatically from the front page's OCR text.
router.post('/:id/scripts', requireRole('LECTURER', 'ADMIN'), requireMembership, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file was uploaded (expected field name "image").' })
    }

    const { scriptId, studentName, regNumber } = req.body
    const imageUrl = await uploadScriptImage(req.file.buffer, req.file.originalname, req.file.mimetype)

    let script
    let isFirstPageOfNewScript = false
    if (scriptId) {
      script = await prisma.script.findFirst({ where: { id: scriptId, sessionId: req.params.id } })
      if (!script) return res.status(404).json({ error: 'That script was not found in this session.' })
    } else {
      isFirstPageOfNewScript = true
      const identifier = [studentName, regNumber].filter(Boolean).join(', ') || null
      script = await prisma.script.create({
        data: {
          sessionId: req.params.id,
          studentName: studentName || null,
          regNumber: regNumber || null,
          studentIdentifier: identifier,
          imageUrl,
          status: 'PENDING',
        },
      })
    }

    const existingPageCount = await prisma.scriptPage.count({ where: { scriptId: script.id } })
    const pageNumber = existingPageCount + 1

    let pageText = ''
    let pageConfidence = 0
    let pageLines = null
    try {
      const result = await extractTextFromImage(imageUrl)
      pageText = result.text
      pageConfidence = result.confidence
      pageLines = result.lines || null
    } catch (ocrErr) {
      console.error('OCR failed on page:', ocrErr)
      await prisma.scriptPage.create({
        data: { scriptId: script.id, pageNumber, imageUrl, ocrText: null, ocrConfidence: 0 },
      })
      await prisma.script.update({ where: { id: script.id }, data: { status: 'FLAGGED' } })
      return res.status(207).json({
        script: await prisma.script.findUnique({ where: { id: script.id }, include: { pages: { select: PAGE_FIELDS } } }),
        warning: `Page ${pageNumber} uploaded, but OCR failed on it. The script has been flagged for manual review.`,
      })
    }

    await prisma.scriptPage.create({
      data: { scriptId: script.id, pageNumber, imageUrl, ocrText: pageText, ocrConfidence: pageConfidence, ...(pageLines ? { ocrLines: pageLines } : {}) },
    })

    // Front page of a brand new script, no name/reg typed in: try to read them
    // automatically from the OCR text. Never overrides a value already typed in.
    let detected = null
    if (isFirstPageOfNewScript && !studentName && !regNumber) {
      detected = await extractStudentInfo(pageText, req.markingSession.classList, { courseDetailsSet: courseDetailsSet(req.markingSession) })
      await fillBlankCourseDetails(req.markingSession, detected)
      // With an attendance sheet or class list already uploaded, the name
      // comes from it straight away, so the lecturer sees the right student
      // while still scanning rather than only after marking.
      let classListEntryId = null
      const match = detected.regNumber ? matchRegNumber(detected.regNumber, req.markingSession.classList) : null
      if (match) {
        detected = { ...detected, name: match.entry.name, regNumber: match.entry.regNumber }
        classListEntryId = match.entry.id
      }
      if (detected.name || detected.regNumber) {
        const identifier = [detected.name, detected.regNumber].filter(Boolean).join(', ') || null
        await prisma.script.update({
          where: { id: script.id },
          data: {
            studentName: detected.name,
            regNumber: detected.regNumber,
            studentIdentifier: identifier,
            classListEntryId,
          },
        })
      }
    }

    const allPages = await prisma.scriptPage.findMany({
      where: { scriptId: script.id },
      orderBy: { pageNumber: 'asc' },
    })
    const combinedText = allPages.map((p) => p.ocrText || '').join('\n\n--- page break ---\n\n')
    const avgConfidence = allPages.reduce((sum, p) => sum + (p.ocrConfidence || 0), 0) / allPages.length

    const updated = await prisma.script.update({
      where: { id: script.id },
      data: { ocrText: combinedText, ocrConfidence: avgConfidence, status: 'DIGITIZED' },
      include: { pages: { orderBy: { pageNumber: 'asc' }, select: PAGE_FIELDS } },
    })

    const duplicates = isFirstPageOfNewScript ? await findDuplicates(prisma, updated) : []
    res.status(201).json({ script: updated, detectedStudentInfo: detected, duplicates })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not process the uploaded page.' })
  }
})

router.put('/scripts/:scriptId/caScore', requireRole('LECTURER', 'ADMIN'), requireScriptMembership, async (req, res) => {
  try {
    const { caScore } = req.body
    const script = await prisma.script.update({
      where: { id: req.params.scriptId },
      data: { caScore: caScore === '' || caScore == null ? null : Number(caScore) },
    })
    res.json(script)
  } catch (err) {
    res.status(404).json({ error: 'Script not found.' })
  }
})

router.delete('/:id/scripts/:scriptId', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    await prisma.script.delete({ where: { id: req.params.scriptId } })
    res.status(204).end()
  } catch (err) {
    res.status(404).json({ error: 'Script not found.' })
  }
})

// POST /api/sessions/:id/scripts/bulkSplit - upload one PDF containing many
// students' scripts, get back the PDF chopped into individual page images and
// grouped into proposed submissions of `pagesPerSubmission` pages each.
// Nothing is saved to the database yet — this is a preview for the lecturer
// to review, edit, drag-and-drop, and adjust before confirming (see
// bulkConfirm below).
//
// IMPORTANT: this step does ZERO OCR, for either mode. OCR and student-info
// detection are deliberately deferred to the Marking step (see /mark below),
// so splitting a big PDF stays fast no matter how many pages it has.
// "manual" cuts the PDF into fixed chunks of pagesPerSubmission pages.
// "auto" starts a new script at every page that looks like the answer
// booklet's front cover (see coverDetect.js), so scripts of different
// lengths split correctly. Neither mode reads any text.
//
// multipart/form-data: pdf (required), mode (manual | auto), pagesPerSubmission (manual only)
router.post('/:id/scripts/bulkSplit', requireRole('LECTURER', 'ADMIN'), requireMembership, uploadPdf.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No PDF file was uploaded (expected field name "pdf").' })
    }

    const auto = req.body.mode === 'auto'
    // A whole number of at least 1; anything else once looped forever.
    const pagesPerSubmission = Math.max(1, Math.floor(Number(req.body.pagesPerSubmission)) || 1)

    // Upload every page image up front, so the lecturer sees real thumbnails
    // while reviewing, and nothing needs re-uploading at confirm time. Each
    // page is rendered, uploaded and let go before the next one is rendered,
    // so only one page image is ever held in memory.
    const pages = []
    for (const image of pageImages(req.file.buffer)) {
      const pageNumber = pages.length + 1
      const imageUrl = await uploadScriptImage(image, `bulk_page_${pageNumber}.jpg`, PAGE_MIME_TYPE)
      pages.push({ pageNumber, imageUrl })
    }
    if (pages.length === 0) {
      return res.status(400).json({ error: 'Could not read any pages from that PDF.' })
    }

    if (auto) {
      const scores = scoreAgainstCover(greyPages(req.file.buffer))
      const threshold = coverThreshold(scores)
      pages.forEach((p, i) => {
        p.coverScore = Math.round(scores[i] * 100) / 100
        // Close to the cut off either way: worth a look before confirming.
        p.unsure = i > 0 && Math.abs(scores[i] - threshold) < 0.15
      })
      const groups = groupsFromScores(scores, threshold).map((g) => ({ pages: pages.slice(g.start, g.end + 1) }))
      return res.json({ mode: 'auto', groups, coversFound: groups.length })
    }

    const groups = []
    for (let i = 0; i < pages.length; i += pagesPerSubmission) {
      groups.push({ pages: pages.slice(i, i + pagesPerSubmission) })
    }

    res.json({ mode: 'manual', groups })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not split this PDF: ' + err.message })
  }
})

// POST /api/sessions/:id/scripts/bulkConfirm - takes the lecturer-reviewed
// (and possibly drag-and-drop-adjusted) groups from bulkSplit and creates the
// Script + ScriptPage records. Deliberately does NO OCR here — every script
// is created as PENDING, and gets digitized + scored automatically once
// Marking starts (see /mark below). This is what keeps Confirm & Upload fast.
// body: { groups: [{ studentName, regNumber, pages: [{ imageUrl }] }] }
router.post('/:id/scripts/bulkConfirm', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    const { groups } = req.body
    if (!Array.isArray(groups) || groups.length === 0) {
      return res.status(400).json({ error: 'No groups to confirm.' })
    }

    const createdScripts = []

    for (const group of groups) {
      const identifier = [group.studentName, group.regNumber].filter(Boolean).join(', ') || null
      // The script and all its pages are written in one go. A marking run
      // already going looks for new scripts as it works, and must never
      // find a script whose pages are still being added.
      // Page order at this point reflects whatever the lecturer dragged/
      // dropped into place — re-number 1..N based on current array order,
      // not the page's original position in the source PDF.
      const script = await prisma.script.create({
        data: {
          sessionId: req.params.id,
          studentName: group.studentName || null,
          regNumber: group.regNumber || null,
          studentIdentifier: identifier,
          imageUrl: group.pages[0]?.imageUrl || null,
          status: 'PENDING',
          pages: { create: group.pages.map((p, i) => ({ pageNumber: i + 1, imageUrl: p.imageUrl })) },
        },
      })

      createdScripts.push(script)
    }

    await logActivity({ type: 'SCRIPTS_UPLOADED', actor: req.user, sessionId: req.params.id, text: `${req.user.name} uploaded ${createdScripts.length} script${createdScripts.length === 1 ? '' : 's'} to ${req.markingSession.title}` })
    res.status(201).json({ scripts: createdScripts })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not confirm these scripts: ' + err.message })
  }
})

// POST /api/sessions/:id/scripts/uploadPage - uploads ONE image and returns
// its URL. Used when the lecturer rotates or crops a page in the split
// review screen: the browser bakes the edit into a new image client-side,
// then sends just that final result here. Untouched pages never hit this
// route at all, so splitting/reviewing stays free of any extra cost unless
// a page is actually edited.
router.post('/:id/scripts/uploadPage', requireRole('LECTURER', 'ADMIN'), requireMembership, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image was uploaded (expected field name "image").' })
    }
    const imageUrl = await uploadScriptImage(req.file.buffer, req.file.originalname || 'edited_page.png', req.file.mimetype || 'image/png')
    res.json({ imageUrl })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not upload the edited page: ' + err.message })
  }
})

// POST /api/sessions/:id/scripts/batchUpload - upload several separate files
// in one go, where EACH FILE is already one individual student's complete
// script: a single image, or a PDF (short or long) belonging to just that
// one student. Unlike bulkSplit, there's no grouping step needed here, since
// each file is already a whole submission on its own — this creates the
// Script + ScriptPage records directly. Same as the other upload paths, no
// OCR happens here; digitizing and scoring happen automatically in Marking.
// multipart/form-data: files (multiple, each image/* or application/pdf)
router.post('/:id/scripts/batchUpload', requireRole('LECTURER', 'ADMIN'), requireMembership, uploadBatch.array('files', 50), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No files were uploaded (expected field name "files").' })
    }

    const createdScripts = []

    for (const file of req.files) {
      const isPdf = file.mimetype === 'application/pdf'
      if (!isPdf && !file.mimetype.startsWith('image/')) continue // a Word file or similar is not a script
      const images = isPdf ? pageImages(file.buffer) : [file.buffer]
      const mime = isPdf ? PAGE_MIME_TYPE : file.mimetype
      const ext = isPdf ? 'jpg' : mime.split('/')[1] || 'png'

      // Upload the pages first, then write the script and all its pages in
      // one go, so a marking run never finds it half made. A PDF with no
      // readable pages leaves nothing behind.
      const urls = []
      for (const image of images) {
        urls.push(await uploadScriptImage(image, `${file.originalname}_page_${urls.length + 1}.${ext}`, mime))
      }
      if (urls.length === 0) continue

      const script = await prisma.script.create({
        data: {
          sessionId: req.params.id,
          status: 'PENDING',
          imageUrl: urls[0],
          pages: { create: urls.map((imageUrl, i) => ({ pageNumber: i + 1, imageUrl })) },
        },
      })
      createdScripts.push(script)
    }

    await logActivity({ type: 'SCRIPTS_UPLOADED', actor: req.user, sessionId: req.params.id, text: `${req.user.name} uploaded ${createdScripts.length} script${createdScripts.length === 1 ? '' : 's'} to ${req.markingSession.title}` })
    res.status(201).json({ scripts: createdScripts })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not upload these files: ' + err.message })
  }
})

// POST /api/sessions/:id/mark - starts (or resumes) the background marking
// queue for every not-yet-scored script in this session: OCR digitizing,
// then LLM scoring against the session's guide, one script at a time.
// Responds immediately; the actual work continues on the server afterward,
// independent of whether the lecturer stays on the page. Poll
// GET /:id/markingStatus for live progress.
router.post('/:id/mark', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!session.guideId) {
      return res.status(400).json({ error: 'This session has no marking guide selected yet.' })
    }

    const guide = await prisma.markingGuide.findUnique({
      where: { id: session.guideId },
      include: { questions: true },
    })
    if (!guide || guide.questions.length === 0) {
      return res.status(400).json({ error: 'The marking guide for this session has no questions.' })
    }

    const queued = await prisma.script.count({ where: { sessionId: session.id, ...MARKABLE } })
    const run = markingRuns.get(session.id)
    const alreadyRunning = Boolean(run)
    // Tell a run already going to look again before it stops, in case it
    // has just checked and found nothing left.
    if (run) run.lookAgain = true
    // Guide arithmetic problems do not stop marking (the lecturer may have
    // chosen them), but the Marking page shows them.
    res.json({ started: true, queued, alreadyRunning, warnings: checkGuideTotals(guide.questions) })

    // Only one run per session. Every confirmed upload calls this route, and
    // each call used to start its own run over the same unmarked scripts, so
    // pages were read and scored several times over. A run already going
    // looks for new scripts each time it reaches the end of its list, so
    // scripts uploaded meanwhile are picked up by it.
    if (alreadyRunning) return

    // Fire-and-forget: do not await this. It keeps running in the Node
    // process after the response has already gone back, so it survives the
    // lecturer navigating away or closing the tab.
    runMarkingQueue(guide, session).catch((err) => console.error('Marking queue failed:', err))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not start marking: ' + err.message })
  }
})

// POST /api/sessions/:id/remark - body: { questionIds }. After the guide is
// edited, re scores those questions on scripts already marked, using the
// saved script text (or the vision transcript for calculation heavy ones).
// A score a lecturer already confirmed by hand is their call and is kept;
// only unconfirmed and auto accepted answers are redone. Runs in the
// background like /mark; the reply says how many answers will be redone.
router.post('/:id/remark', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    const session = req.markingSession
    if (req.user.role !== 'ADMIN' && session.createdById !== req.user.id) {
      return res.status(403).json({ error: 'Only this session\'s Coordinator can re mark it.' })
    }
    const ids = Array.isArray(req.body.questionIds) ? req.body.questionIds : []
    const questions = await prisma.question.findMany({ where: { id: { in: ids }, guideId: session.guideId || '' } })
    if (questions.length === 0) return res.status(400).json({ error: 'No changed questions to re mark.' })

    const answers = await prisma.scriptAnswer.findMany({
      where: { questionId: { in: questions.map((q) => q.id) }, script: { sessionId: session.id } },
      include: { script: { select: { id: true, ocrText: true } } },
    })
    const redo = answers.filter((a) => a.confirmedAt == null || a.autoAccepted)
    res.json({ started: true, answers: redo.length, keptConfirmed: answers.length - redo.length })

    trackUsage(() => remarkAnswers(redo, questions, session))
      .then(({ usage }) => console.log(`AI use for re marking ${redo.length} answers in session ${session.id}: ${usageSummary(usage)}`))
      .catch((err) => console.error('Re marking failed:', err))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not start re marking: ' + err.message })
  }
})

const NO_LABELS = 'No labels.'

// A drawn answer is never auto accepted: confidence is capped at medium so
// a lecturer always checks it. With labelled === false, points expecting a
// labelled drawing are capped at the attempt mark (markingPoints.js).
function reviewDrawnAnswer(r, labelled, countBest = null) {
  const { breakdown, changed } = capUnlabelledDrawing(r.stepBreakdown, labelled)
  const out = { ...r, confidence: r.confidence === 'high' ? 'medium' : r.confidence }
  if (changed) {
    out.stepBreakdown = breakdown
    out.suggestedScore = bestTotal(breakdown.map((p) => p.awarded), countBest)
  }
  return out
}

async function remarkAnswers(answers, questions, session) {
  const byId = new Map(questions.map((q) => [q.id, q]))
  const touchedScripts = new Set()
  // One request per script for all its changed parts, instead of one
  // request per part, each carrying the whole script. A calculation read
  // from the image and a drawing seen before are reused from the saved
  // answer, so re marking needs no new vision call.
  const byScript = new Map()
  for (const a of answers) {
    if (!byId.has(a.questionId)) continue
    if (!byScript.has(a.scriptId)) byScript.set(a.scriptId, [])
    byScript.get(a.scriptId).push(a)
  }
  for (const list of byScript.values()) {
    const ocrText = list[0].script.ocrText || ''
    const extras = {}
    for (const a of list) {
      const q = byId.get(a.questionId)
      const working = q.isCalculationHeavy && a.visionTranscript
      if (working || a.diagramDescription) extras[q.id] = { working: working || null, diagram: a.diagramDescription || null }
    }
    const qs = list.map((a) => byId.get(a.questionId)).filter((q) => ocrText || extras[q.id]?.working)
    if (qs.length === 0) continue
    let scored
    try {
      scored = await scoreScriptAgainstGuide(trimmedForMarking(ocrText), qs, { extras })
    } catch (err) {
      console.error(`Re marking script ${list[0].scriptId} failed:`, err)
      continue
    }
    for (const a of list) {
      const q = byId.get(a.questionId)
      const result = scored.find((r) => r?.questionId === a.questionId)
      if (!result) continue
      const r = a.diagramDescription ? reviewDrawnAnswer(result, !a.diagramDescription.startsWith(NO_LABELS), q.countBest) : result
      const autoAccept = session.autoAcceptHighConfidence && r.confidence === 'high'
      try {
        await prisma.scriptAnswer.update({
          where: { id: a.id },
          data: {
            suggestedScore: r.suggestedScore,
            reasoning: r.reasoning,
            remark: r.remark || null,
            confidence: r.confidence || null,
            extractedText: r.answerText || a.extractedText,
            stepBreakdown: r.stepBreakdown || null,
            ...(autoAccept
              ? { confirmedScore: r.suggestedScore, confirmedAt: new Date(), autoAccepted: true }
              : { confirmedScore: null, confirmedAt: null, autoAccepted: false }),
          },
        })
        touchedScripts.add(a.scriptId)
      } catch (err) {
        console.error(`Re marking answer ${a.id} failed:`, err)
      }
    }
  }
  for (const scriptId of touchedScripts) {
    const all = await prisma.scriptAnswer.findMany({ where: { scriptId } })
    await prisma.script.update({
      where: { id: scriptId },
      data: {
        totalScore: await scriptTotal(scriptId),
        hasLowConfidenceScore: all.some((x) => x.confidence === 'low'),
        // Anything now waiting on a lecturer puts the script back in review.
        ...(all.some((x) => x.confirmedAt == null) ? { status: 'SCORED' } : {}),
      },
    })
  }
}

// True when the session has all its course details, so a front page is
// only needed for the student's reg number.
function courseDetailsSet(session) {
  return ['courseCode', 'semester', 'academicSession'].every((f) => session?.[f] && String(session[f]).trim())
}

// Fills any course code, semester or academic session the lecturer left
// blank on the session, from what a script's front page says. Each field
// is only written while it is still blank in the database, so a value the
// lecturer typed (or one an earlier script already filled) is never
// overwritten, even with several uploads running at once.
async function fillBlankCourseDetails(session, detected) {
  const fill = courseDetailsToFill(session, detected)
  for (const [field, value] of Object.entries(fill)) {
    try {
      await prisma.markingSession.updateMany({
        where: { id: session.id, OR: [{ [field]: null }, { [field]: '' }] },
        data: { [field]: value },
      })
      session[field] = value
    } catch (err) {
      // Nice to have only, so a failure here never fails the upload or marking.
      console.error(`Could not fill session ${field} from front page:`, err)
    }
  }
}

// Scripts a marking run should take: not marked yet, or flagged by an
// earlier run that failed before any answer was saved. A script a lecturer
// flagged by hand has answers, so it is left alone.
const MARKABLE = {
  OR: [{ status: { in: ['PENDING', 'DIGITIZED'] } }, { status: 'FLAGGED', answers: { none: {} } }],
}

// Sessions with a marking run going in this server process, and sessions
// whose last run stopped because the AI's daily allowance ran out. Held in
// memory: Render runs one server process, and after a restart nothing is
// running, so pressing Mark again simply starts a fresh run.
const markingRuns = new Map() // sessionId -> { lookAgain }
const markingPaused = new Map() // sessionId -> { reason, at }

// Google Vision pages read at the same time for one script. Reading them
// one by one was the slowest part of marking (about 1 s a page).
const OCR_PAGES_AT_ONCE = 4

async function runMarkingQueue(guide, session) {
  const run = { lookAgain: false }
  markingRuns.set(session.id, run)
  markingPaused.delete(session.id)
  const tried = new Set()
  try {
    // Keeps going until no markable script is left, so scripts uploaded
    // while this run was busy are marked too. Each script is tried once per
    // run, so one that keeps failing cannot loop forever.
    for (;;) {
      const scripts = await prisma.script.findMany({
        where: { sessionId: session.id, id: { notIn: [...tried] }, ...MARKABLE },
        include: { pages: { orderBy: { pageNumber: 'asc' } } },
        orderBy: { uploadedAt: 'asc' },
      })
      if (scripts.length === 0) {
        if (!run.lookAgain) return
        run.lookAgain = false
        continue
      }
      console.log(`Marking run for session ${session.id}: ${scripts.length} script(s) to mark`)
      for (const script of scripts) {
        tried.add(script.id)
        console.log(`Marking script ${script.id}: ${script.ocrText ? 'text already read' : `reading ${script.pages.length} page(s)`}`)
        // Every AI call for this script is counted, for the thesis and to
        // see how much of the free allowance one script takes.
        const { result: outcome, usage } = await trackUsage(() => markScript(script, guide, session))
        console.log(`AI use for script ${script.id} (${outcome}): ${usageSummary(usage)}`)
        if (outcome === 'paused') return
      }
    }
  } finally {
    markingRuns.delete(session.id)
  }
}

// OCRs (if needed) and scores one script. Returns 'paused' when the AI's
// daily allowance has run out, so the run stops instead of failing every
// remaining script the same way.
// The script text as sent to the marking AI, without repeated headers and
// other clutter. The saved text is left as it was read.
function trimmedForMarking(text) {
  const trimmed = trimForMarking(text)
  if (trimmed.length < text.length) console.log(`Trimmed script text before marking: ${trimSummary(text, trimmed)}`)
  return trimmed
}

async function markScript(script, guide, session) {
  try {
    let ocrText = script.ocrText

    if (!ocrText) {
      const results = await mapLimit(script.pages, OCR_PAGES_AT_ONCE, async (page) => {
        // A page already read in a run that paused keeps its text, so Resume
        // does not spend the allowance reading it again.
        if (page.ocrText != null) return { text: page.ocrText, confidence: page.ocrConfidence ?? 0, model: 'saved' }
        const result = await extractTextFromImage(page.imageUrl)
        await prisma.scriptPage.update({
          where: { id: page.id },
          // The line positions come in the same reply; kept for the marked
          // script's red ink (see markedLayout.js).
          data: { ocrText: result.text, ocrConfidence: result.confidence, ...(result.lines ? { ocrLines: result.lines } : {}) },
        })
        return result
      })
      console.log(`Pages read for script ${script.id}: ${pagesByModel(results)}`)
      const pageTexts = results.map((r) => r.text || '')
      const confidenceSum = results.reduce((sum, r) => sum + r.confidence, 0)
      ocrText = pageTexts.join('\n\n--- page break ---\n\n')
      const avgConfidence = script.pages.length ? confidenceSum / script.pages.length : 0

      // Student info detection was deferred from splitting to right here —
      // only fill in whatever the lecturer didn't already type in manually.
      let studentName = script.studentName
      let regNumber = script.regNumber
      if ((!studentName || !regNumber) && pageTexts[0]) {
        const detected = await extractStudentInfo(pageTexts[0], session.classList, { courseDetailsSet: courseDetailsSet(session) })
        await fillBlankCourseDetails(session, detected)
        studentName = studentName || detected.name
        regNumber = regNumber || detected.regNumber
      }

      // If the session has a roster (attendance sheet and/or official
      // class list, merged), a matching reg number overrides both the
      // manually typed and AI-detected name/reg number with the roster's
      // canonical values — reg number is the one field OCR/manual entry
      // gets reliably enough to match on, name is not. Still matches even
      // if the roster entry is itself currently flagged, so the script
      // stays associated with it and picks up the corrected name
      // automatically once the lecturer resolves the flag.
      let classListEntryId = null
      if (regNumber && Array.isArray(session.classList) && session.classList.length > 0) {
        const match = matchRegNumber(regNumber, session.classList)
        if (match) {
          studentName = match.entry.name
          regNumber = match.entry.regNumber
          classListEntryId = match.entry.id
        }
      }

      await prisma.script.update({
        where: { id: script.id },
        data: {
          ocrText,
          ocrConfidence: avgConfidence,
          status: 'DIGITIZED',
          studentName,
          regNumber,
          classListEntryId,
          studentIdentifier: [studentName, regNumber].filter(Boolean).join(', ') || script.studentIdentifier,
        },
      })
    }

    // Calculation heavy parts and parts that may be answered with a drawing
    // or a table are looked at first, from the page images: OCR mangles
    // maths, cannot read a drawing and mixes a table's columns. What the
    // vision model sees is added under the script text for that part only,
    // and then the whole guide is marked in one pass. Before, each of these
    // parts was marked twice (once from the OCR text, then again with the
    // whole script and the vision text), which cost one whole script
    // request per part. A vision failure just leaves the OCR text.
    const pageImageUrls = script.pages.map((p) => p.imageUrl).filter(Boolean)
    const extras = {}
    const seenById = new Map()
    for (const q of guide.questions.filter((x) => x.isCalculationHeavy)) {
      try {
        const working = await transcribeCalculationFromImage(pageImageUrls, { text: q.text, maxMarks: q.maxMarks })
        if (working) extras[q.id] = { ...extras[q.id], working }
      } catch (err) {
        if (err.code === AI_DAILY_LIMIT) throw err
        console.error(`Calculation heavy re transcription failed for question ${q.id}:`, err)
      }
    }
    for (const q of guide.questions.filter(needsDiagramLook)) {
      try {
        const seen = await describeDiagramFromImage(pageImageUrls, q)
        if (!seen?.present) continue
        seenById.set(q.id, seen)
        extras[q.id] = { ...extras[q.id], diagram: seen.description }
      } catch (err) {
        if (err.code === AI_DAILY_LIMIT) throw err
        console.error(`Diagram reading failed for question ${q.id}:`, err)
      }
    }

    const byId = new Map(guide.questions.map((q) => [q.id, q]))
    const results = (await scoreScriptAgainstGuide(trimmedForMarking(ocrText), guide.questions, { extras })).map((r) => {
      const q = byId.get(r.questionId)
      const seen = seenById.get(r.questionId)
      const working = extras[r.questionId]?.working
      // Drawn answers always go to a human (see reviewDrawnAnswer), and the
      // description is kept with the answer so re marking applies the same
      // label rule without looking at the images again.
      const out = seen ? reviewDrawnAnswer(r, seen.labelled, q?.countBest) : r
      return {
        ...out,
        ...(working ? { visionTranscript: working } : {}),
        ...(seen ? { diagramDescription: seen.labelled === false ? `${NO_LABELS} ${seen.description}` : seen.description } : {}),
      }
    })

    let totalSuggested = 0
    let hasLowConfidence = false

    for (const r of results) {
      const existing = await prisma.scriptAnswer.findFirst({
        where: { scriptId: script.id, questionId: r.questionId },
      })
      // High-confidence auto-accept: if this session has it enabled and the
      // AI is confident, the score is confirmed immediately, no human
      // review step needed. Anything not high-confidence still goes
      // through the normal human confirm flow untouched.
      const autoAccept = session.autoAcceptHighConfidence && r.confidence === 'high'
      const answerData = {
        suggestedScore: r.suggestedScore,
        reasoning: r.reasoning,
        remark: r.remark || null,
        confidence: r.confidence || null,
        extractedText: r.answerText || ocrText,
        visionTranscript: r.visionTranscript || null,
        diagramDescription: r.diagramDescription || null,
        stepBreakdown: r.stepBreakdown || null,
        ...(autoAccept ? { confirmedScore: r.suggestedScore, confirmedAt: new Date(), autoAccepted: true } : {}),
      }
      if (existing) {
        await prisma.scriptAnswer.update({ where: { id: existing.id }, data: answerData })
      } else {
        await prisma.scriptAnswer.create({ data: { scriptId: script.id, questionId: r.questionId, ...answerData } })
      }
      totalSuggested += r.suggestedScore || 0
      if (r.confidence === 'low') hasLowConfidence = true
    }

    await prisma.script.update({
      where: { id: script.id },
      data: { totalScore: await scriptTotal(script.id), hasLowConfidenceScore: hasLowConfidence, status: 'SCORED' },
    })
    markFailures.delete(script.id)
    return 'done'
  } catch (err) {
    if (err.code === AI_DAILY_LIMIT) {
      // Not this script's fault: leave it as it is (its OCR text is saved)
      // so the next run picks it up without reading the pages again.
      console.warn(`Marking paused for session ${session.id}: ${err.message}`)
      markingPaused.set(session.id, { reason: 'AI_DAILY_LIMIT', at: new Date() })
      return 'paused'
    }
    console.error(`Marking failed for script ${script.id}:`, err)
    recordFailure(script.id, err)
    await prisma.script.update({ where: { id: script.id }, data: { status: 'FLAGGED' } }).catch(() => {})
    return 'failed'
  }
}

// GET /api/sessions/:id/markingStatus - polled by the Marking page for live
// progress: how many scripts are marked (SCORED or REVIEWED) out of the
// total, plus a per-script summary for the queue table.
router.get('/:id/markingStatus', requireMembership, async (req, res) => {
  try {
    const scripts = await prisma.script.findMany({
      where: { sessionId: req.params.id },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        studentName: true,
        regNumber: true,
        studentIdentifier: true,
        status: true,
        totalScore: true,
        hasLowConfidenceScore: true,
        updatedAt: true,
        _count: { select: { answers: true } },
      },
    })
    const total = scripts.length
    const markedCount = scripts.filter((s) => s.status === 'SCORED' || s.status === 'REVIEWED').length
    res.json({
      total,
      markedCount,
      running: markingRuns.has(req.params.id),
      paused: markingPaused.get(req.params.id) || null,
      // answerCount: Results lists only scripts with answers, so the page
      // knows whether Edit can open this one. failReason: why marking
      // failed, when this server process saw it fail.
      scripts: withDuplicateFlags(scripts).map(({ _count, ...s }) => ({
        ...s,
        answerCount: _count.answers,
        failReason: s.status === 'FLAGGED' ? markFailures.get(s.id)?.reason || null : null,
      })),
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load marking status: ' + err.message })
  }
})

// GET /api/sessions/:id/coordinatorOverview - session-wide progress plus a
// per-marker breakdown, for the Coordinator's oversight dashboard. Only the
// coordinator, a Full access marker or the Admin can see how others are doing.
// GET /api/sessions/:id/overview - the session at a glance for anyone in
// it: details, counts and who the lecturers are. The join code and pending
// requests are only included for people who can add lecturers, since the
// code lets anyone who has it straight in.
router.get('/:id/overview', requireMembership, async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({
      where: { id: req.params.id },
      include: {
        createdBy: { select: { id: true, name: true } },
        guide: { select: { id: true, title: true, isDraft: true, questions: { select: { number: true, subLabel: true, assignedMarkerId: true }, orderBy: { order: 'asc' } } } },
        markers: { where: { status: { in: ['APPROVED', 'PENDING'] } }, include: { user: { select: { id: true, name: true, email: true } } } },
      },
    })
    const canManage = await canManageMarkers(session, req.user.id, req.user.role)
    if (canManage && !session.joinCode) session.joinCode = await assignJoinCode(session.id)

    const [scriptsScanned, answers] = await Promise.all([
      prisma.script.count({ where: { sessionId: session.id } }),
      prisma.scriptAnswer.findMany({
        where: { script: { sessionId: session.id } },
        select: { confirmedAt: true, autoAccepted: true },
      }),
    ])
    // An answer counts as marked once a lecturer confirmed it, or the AI
    // score was accepted automatically under the session's setting.
    const marked = answers.filter((a) => a.confirmedAt || a.autoAccepted).length
    const roster = Array.isArray(session.classList) ? session.classList.length : 0

    const questions = session.guide?.questions || []
    const label = (q) => `Q${q.number}${q.subLabel || ''}`
    const lecturers = session.markers
      .filter((m) => m.status === 'APPROVED')
      .map((m) => ({
        id: m.user.id,
        name: m.user.name,
        email: m.user.email,
        accessLevel: m.accessLevel,
        isCoordinator: m.user.id === session.createdById,
        questions: questions.filter((q) => q.assignedMarkerId === m.user.id).map(label),
      }))
      .sort((a, b) => Number(b.isCoordinator) - Number(a.isCoordinator) || a.name.localeCompare(b.name))
    const pending = session.markers.filter((m) => m.status === 'PENDING').map((m) => ({ id: m.user.id, name: m.user.name, email: m.user.email }))

    res.json({
      id: session.id,
      title: session.title,
      courseCode: session.courseCode,
      examinationType: session.examinationType,
      academicSession: session.academicSession,
      semester: session.semester,
      department: session.department,
      faculty: session.faculty,
      status: session.status,
      createdAt: session.createdAt,
      createdBy: session.createdBy,
      guide: session.guide ? { id: session.guide.id, title: session.guide.title, published: !session.guide.isDraft, questionCount: questions.length } : null,
      joinCode: canManage ? session.joinCode : null,
      canManage,
      counts: {
        lecturers: lecturers.length,
        // Students on the class list when one was uploaded, otherwise one
        // per scanned script.
        students: roster || scriptsScanned,
        scriptsScanned,
        answers: answers.length,
        marked,
        markedPercent: answers.length ? Math.round((marked / answers.length) * 100) : 0,
        unclaimedQuestions: questions.filter((q) => !q.assignedMarkerId).length,
      },
      lecturers,
      pending: canManage ? pending : [],
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load the session overview: ' + err.message })
  }
})

// GET /api/sessions/:id/teamCheck - asked by the frontend when the
// coordinator presses Start Marking: are they marking alone with questions
// nobody holds? If so it offers Add lecturers or Skip for now.
router.get('/:id/teamCheck', requireMembership, async (req, res) => {
  try {
    const session = req.markingSession
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.json({ otherLecturers: 0, unclaimed: 0, askToAddLecturers: false })
    }
    const [markers, questions] = await Promise.all([
      prisma.sessionMarker.findMany({ where: { sessionId: session.id, status: 'APPROVED' }, select: { userId: true } }),
      session.guideId
        ? prisma.question.findMany({ where: { guideId: session.guideId }, select: { assignedMarkerId: true } })
        : [],
    ])
    res.json(teamCheck({ markers, questions, userId: req.user.id }))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not check lecturers: ' + err.message })
  }
})

// POST /api/sessions/:id/assignUnclaimed - gives every question nobody holds
// to the person asking. Used by Skip for now (body { onlyIfAlone: true }) and
// by Assign all to me on Coordinator Overview.
// The WHERE assignedMarkerId IS NULL is what keeps this safe: a question
// someone claimed a moment ago is never taken from them, because the
// database only updates rows that are still empty at the time of writing.
router.post('/:id/assignUnclaimed', requireRole('LECTURER', 'ADMIN'), requireMembership, async (req, res) => {
  try {
    const session = req.markingSession
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'Only the coordinator of this session can assign questions.' })
    }
    if (!session.guideId) return res.status(400).json({ error: 'Attach a marking guide first.' })

    const me = await prisma.sessionMarker.findUnique({
      where: { sessionId_userId: { sessionId: session.id, userId: req.user.id } },
    })
    if (!me || me.status !== 'APPROVED') {
      return res.status(400).json({ error: 'Join this session as a marker first.' })
    }

    // Skip for now only applies while they are still alone. If a colleague
    // joined between the prompt opening and the click, leave the questions
    // for them to claim.
    if (req.body?.onlyIfAlone) {
      const others = await prisma.sessionMarker.count({
        where: { sessionId: session.id, status: 'APPROVED', userId: { not: req.user.id } },
      })
      if (others > 0) return res.json({ assigned: 0, otherLecturers: others })
    }

    const { count } = await prisma.question.updateMany({
      where: { guideId: session.guideId, assignedMarkerId: null },
      data: { assignedMarkerId: req.user.id },
    })
    if (count > 0) {
      await logActivity({
        type: 'QUESTIONS_ASSIGNED',
        actor: req.user,
        sessionId: session.id,
        text: `${req.user.name} took ${count} unclaimed question${count === 1 ? '' : 's'} in ${session.title}`,
      })
    }
    res.json({ assigned: count, otherLecturers: 0 })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not assign questions: ' + err.message })
  }
})

router.get('/:id/coordinatorOverview', requireMembership, async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({
      where: { id: req.params.id },
      include: {
        markers: { where: { status: 'APPROVED' }, include: { user: { select: { id: true, name: true, email: true } } } },
        guide: { include: { questions: { select: { id: true, number: true, subLabel: true, assignedMarkerId: true }, orderBy: { order: 'asc' } } } },
      },
    })
    if (!session) return res.status(404).json({ error: 'Session not found.' })
    if (!(await canManageMarkers(session, req.user.id, req.user.role))) {
      return res.status(403).json({ error: 'Only the coordinator of this session can see the overview.' })
    }

    const scriptCount = await prisma.script.count({ where: { sessionId: session.id } })
    const answers = await prisma.scriptAnswer.findMany({
      where: { script: { sessionId: session.id } },
      select: {
        confidence: true,
        confirmedAt: true,
        autoAccepted: true,
        question: { select: { assignedMarkerId: true } },
      },
    })

    const aiMarked = answers.length
    const autoAccepted = answers.filter((a) => a.autoAccepted).length
    const humanReviewRequired = answers.filter((a) => !a.autoAccepted).length
    const humanReviewCompleted = answers.filter((a) => !a.autoAccepted && a.confirmedAt).length
    const pendingReview = humanReviewRequired - humanReviewCompleted

    const perMarker = session.markers.map(({ user }) => {
      const assignedAnswers = answers.filter((a) => a.question.assignedMarkerId === user.id)
      const reviewed = assignedAnswers.filter((a) => a.confirmedAt).length
      const auto = assignedAnswers.filter((a) => a.autoAccepted).length
      return {
        user,
        assigned: assignedAnswers.length,
        reviewed,
        autoAccepted: auto,
        confirmedByMarker: reviewed - auto,
        pending: assignedAnswers.length - reviewed,
        questions: (session.guide?.questions || []).filter((q) => q.assignedMarkerId === user.id).length,
      }
    })
    const unclaimedQuestions = (session.guide?.questions || [])
      .filter((q) => !q.assignedMarkerId)
      .map((q) => `${q.number}${q.subLabel || ''}`)

    res.json({
      scriptCount,
      aiMarked,
      autoAccepted,
      humanReviewRequired,
      humanReviewCompleted,
      pendingReview,
      perMarker,
      unclaimedQuestions,
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not load the coordinator overview: ' + err.message })
  }
})

// POST /api/sessions/:id/classList - upload a document (typed class list,
// PDF/DOCX, or a scanned/photographed attendance sheet, image) containing
// student names and reg numbers. Extracts, structures via Groq, and merges
// into whatever roster the session already has (see roster.js) — does NOT
// replace it, since attendance and the official list are usually different
// subsets of the same class and both are worth keeping. Can be called at
// any point in a session's life, any number of times, in either order.
router.post('/:id/classList', requireMembership, uploadPdf.single('document'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No document was uploaded (expected field name "document").' })
    }

    const isImage = req.file.mimetype.startsWith('image/')
    let rawText
    if (isImage) {
      const { text } = await extractTextFromImage(req.file.buffer)
      rawText = text
    } else {
      rawText = await extractTextFromDocument(req.file.buffer, req.file.mimetype)
    }

    if (!rawText || !rawText.trim()) {
      return res.status(400).json({ error: 'Could not find any readable text in that document.' })
    }

    const rows = await parseClassList(rawText)
    if (rows.length === 0) {
      return res.status(400).json({ error: 'Could not identify any student names and reg numbers in that document.' })
    }

    const documentUrl = await uploadScriptImage(req.file.buffer, req.file.originalname, req.file.mimetype)
    const uploadId = `clu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

    const { merged, addedCount, flaggedCount } = mergeClassListEntries(req.markingSession.classList, rows, uploadId)

    const uploads = Array.isArray(req.markingSession.classListUploads) ? [...req.markingSession.classListUploads] : []
    uploads.push({
      id: uploadId,
      documentUrl,
      mimeType: req.file.mimetype,
      previewText: isImage ? null : rawText.slice(0, 8000),
      uploadedAt: new Date().toISOString(),
    })

    const session = await prisma.markingSession.update({
      where: { id: req.params.id },
      data: { classList: merged, classListUploads: uploads },
    })

    // Retroactively re-match already-digitized scripts too, since a roster
    // very plausibly arrives after scripts have already been marked (the
    // whole reason the class list can be uploaded any time, not just up
    // front). Only touches scripts with no roster match yet, so it never
    // overwrites a match, or a name, the lecturer has already resolved.
    const unmatchedScripts = await prisma.script.findMany({
      where: { sessionId: req.params.id, classListEntryId: null, regNumber: { not: null } },
    })
    let rematchedCount = 0
    for (const s of unmatchedScripts) {
      const match = matchRegNumber(s.regNumber, merged)
      if (!match) continue
      await prisma.script.update({
        where: { id: s.id },
        data: { studentName: match.entry.name, regNumber: match.entry.regNumber, classListEntryId: match.entry.id },
      })
      rematchedCount++
    }

    res.json({
      classList: session.classList,
      classListUploads: session.classListUploads,
      addedCount,
      flaggedCount,
      rematchedCount,
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not process that document: ' + err.message })
  }
})

router.get('/:id/classList', requireMembership, async (req, res) => {
  res.json({
    classList: req.markingSession.classList || [],
    classListUploads: req.markingSession.classListUploads || [],
  })
})

// PUT /api/sessions/:id/classList/:entryId - resolve a flagged (conflicting)
// entry: the lecturer picks one of the two candidate names/reg numbers, or
// types a fresh correction. Also propagates the corrected name/reg number to
// any script already matched to this entry, so Results doesn't keep showing
// a name the lecturer just fixed.
// body: { name, regNumber }
router.put('/:id/classList/:entryId', requireMembership, async (req, res) => {
  const { name, regNumber } = req.body
  if (!name?.trim() || !regNumber?.trim()) {
    return res.status(400).json({ error: 'Both name and reg number are required.' })
  }

  const list = Array.isArray(req.markingSession.classList) ? [...req.markingSession.classList] : []
  const idx = list.findIndex((e) => e.id === req.params.entryId)
  if (idx === -1) return res.status(404).json({ error: 'That roster entry was not found.' })

  list[idx] = { ...list[idx], name: name.trim(), regNumber: regNumber.trim(), flagged: false, conflict: null }

  await prisma.markingSession.update({ where: { id: req.params.id }, data: { classList: list } })
  await prisma.script.updateMany({
    where: { sessionId: req.params.id, classListEntryId: req.params.entryId },
    data: { studentName: name.trim(), regNumber: regNumber.trim() },
  })

  res.json({ classList: list })
})

router.get('/:id/export', requireMembership, async (req, res) => {
  try {
    const session = await prisma.markingSession.findUnique({ where: { id: req.params.id }, include: { guide: { select: { answerRule: true } } } })
    if (!session) return res.status(404).json({ error: 'Session not found.' })

    const scripts = await prisma.script.findMany({
      where: { sessionId: req.params.id },
      orderBy: { studentName: 'asc' },
      include: { answers: { select: { confirmedAt: true, confirmedScore: true, question: { select: { number: true } } } } },
    })

    // A script matched to a roster entry that's still flagged (conflicting
    // name/reg number between two uploads) must be resolved before export,
    // since the export is the institutional record — silently picking one
    // of two candidate names would be exactly the wrong place to guess.
    const unresolvedScripts = findUnresolvedScripts(scripts, session.classList)
    if (unresolvedScripts.length > 0) {
      return res.status(409).json({
        error: `${unresolvedScripts.length} student${unresolvedScripts.length !== 1 ? 's have' : ' has'} a name conflict in the class list that needs review before exporting.`,
        unresolvedScripts: unresolvedScripts.map((s) => ({ id: s.id, classListEntryId: s.classListEntryId })),
      })
    }

    const format = req.query.format === 'pdf' ? 'pdf' : 'xlsx'
    // scores=exam gives exam scores only; anything else adds CA and grades.
    const scores = req.query.scores === 'exam' ? 'exam' : 'total'
    const columns = RESULT_COLUMNS[scores]
    const rows = scripts.map((s) => resultRow(s, scores, session.guide?.answerRule))
    const safeName = session.title.replace(/[^a-z0-9]/gi, '_')
    await logActivity({ type: 'RESULTS_EXPORTED', actor: req.user, sessionId: session.id, text: `${req.user.name} exported results for ${session.title}` })

    if (format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}_results.pdf"`)
      writeResultsPdf(res, session, columns, rows)
      return
    }

    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Results')

    sheet.mergeCells('A1:F1')
    sheet.getCell('A1').value = session.title
    sheet.getCell('A1').font = { size: 16, bold: true }

    sheet.mergeCells('A2:F2')
    sheet.getCell('A2').value = `Department: ${session.department || 'Not set'}`
    sheet.mergeCells('A3:F3')
    sheet.getCell('A3').value = `Faculty: ${session.faculty || 'Not set'}`

    sheet.addRow([])
    sheet.addRow(columns.map(([, label]) => label))
    const tableHeaderRow = sheet.lastRow
    tableHeaderRow.font = { bold: true }
    tableHeaderRow.eachCell((cell) => {
      cell.border = { bottom: { style: 'thin' } }
    })

    rows.forEach((row) => sheet.addRow(columns.map(([key]) => row[key] ?? '')))

    sheet.columns.forEach((col) => {
      col.width = 22
    })

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}_results.xlsx"`)

    await workbook.xlsx.write(res)
    res.end()
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not generate the export.' })
  }
})

// GET /api/sessions/:id/analytics - real cohort-level stats for this session,
// computed from actual confirmed/suggested scores.
router.get('/:id/analytics', requireMembership, async (req, res) => {
  try {
    const analytics = await computeSessionAnalytics(req.params.id)
    res.json(analytics)
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not compute analytics.' })
  }
})

// GET /api/sessions/:id/cohort - grade distribution, entry year and
// programme breakdowns, and item analysis for one session (see cohort.js).
router.get('/:id/cohort', requireMembership, async (req, res) => {
  try {
    res.json(await loadCohortReport(req.params.id))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not compute the cohort analytics.' })
  }
})

// GET /api/sessions/:id/evaluation - how closely the AI's suggested scores
// match the lecturer's confirmed ones (see evaluation.js). ?format=csv
// returns the raw answer pairs instead, for pooling sessions in Excel/SPSS.
router.get('/:id/evaluation', requireMembership, async (req, res) => {
  try {
    const rows = await loadEvaluationRows(req.params.id)
    if (req.query.format === 'csv') {
      const safeName = req.markingSession.title.replace(/[^a-z0-9]/gi, '_')
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}_evaluation.csv"`)
      return res.send(evaluationCsv(rows))
    }
    res.json(buildEvaluationReport(rows))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Could not compute the evaluation.' })
  }
})

export default router