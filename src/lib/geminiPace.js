// Paces Gemini requests per model, so page reading and the vision look do
// not use up their own retries by sending pages faster than the free
// per minute limit allows.
//
// Two parts:
//  - spacing: requests to one model start at least 60s / GEMINI_RPM apart
//    (default 10 a minute). Google shows each model's free limits only in
//    AI Studio (ai.dev/rate-limit), so set GEMINI_RPM to the number shown
//    there for the reading model. GEMINI_RPM=off turns the spacing off.
//  - hold: when Gemini answers a per minute 429 with a retry delay, every
//    request to that model waits until the delay is over, instead of each
//    one being refused in turn.

const next = new Map() // model -> earliest start time (ms) for the next request
const heldUntil = new Map() // model -> time a per minute 429 clears

export function geminiRpm() {
  if (String(process.env.GEMINI_RPM).toLowerCase() === 'off') return Infinity
  const n = Number(process.env.GEMINI_RPM)
  return Number.isFinite(n) && n > 0 ? n : 10
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Waits for this model's turn. The slot is claimed before waiting, so
// parallel callers line up one gap apart. now and sleep are only passed by
// tests.
export async function paceGemini(model, { sleep = realSleep, now = () => Date.now() } = {}) {
  const gap = 60000 / geminiRpm()
  const t = now()
  const slot = Math.max(next.get(model) || 0, heldUntil.get(model) || 0, t)
  next.set(model, slot + gap)
  if (slot > t) await sleep(slot - t)
}

// A per minute 429: hold every request to this model for ms.
export function holdGemini(model, ms, now = Date.now()) {
  heldUntil.set(model, Math.max(heldUntil.get(model) || 0, now + ms))
}

// Only for tests.
export function resetGeminiPace() {
  next.clear()
  heldUntil.clear()
}
