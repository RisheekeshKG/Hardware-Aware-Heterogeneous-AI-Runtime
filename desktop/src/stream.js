// Follows a runtime event stream (Server-Sent Events) whose events are numbered by `seq`.
// Used for a script run's output and for a notebook kernel's events.
//
// Only events newer than the last one seen are passed on, so reconnects never apply
// anything twice. If the stream breaks: catch up once by polling from the last seq, then
// reopen the stream from there with a 1/2/5/10 s backoff. After 3 failures, poll every
// second instead. A 404 means the thing being followed is gone (the runtime restarted).
//
// onPhase(phase): connecting · live · reconnecting · polling · gone
// onEnd(final):   the server said it's over (`endEvent`), or polling found it finished
// Returns a function that stops following.

const BACKOFF_MS = [1000, 2000, 5000, 10000]
const MAX_STREAM_FAILURES = 3
// A connection must stay up this long before its failure stops counting toward the
// fallback; otherwise a link that opens and then drops would retry forever.
const HEALTHY_MS = 10000

export function followStream({ url, poll, onEvents, onPhase, onEnd, endEvent = 'done', since = -1 }) {
  let disposed = false
  let finished = false
  let source = null
  let timer = null
  let failures = 0
  let openedAt = 0
  let lastSeq = since

  const phase = (value) => { if (!disposed) onPhase?.(value) }

  const accept = (events) => {
    const fresh = []
    for (const event of events) {
      if (typeof event?.seq !== 'number' || event.seq <= lastSeq) continue
      lastSeq = event.seq
      fresh.push(event)
    }
    if (fresh.length && !disposed) onEvents(fresh)
  }

  const finish = (final) => {
    if (finished) return
    finished = true
    source?.close()
    window.clearTimeout(timer)
    if (!disposed) onEnd?.(final)
  }

  // poll(since) → { events, ended, final }
  const catchUp = async () => {
    const result = await poll(lastSeq)
    accept(result.events || [])
    if (result.ended) finish(result.final)
  }

  const gone = (error) => {
    if (error.status !== 404) return false
    finished = true
    phase('gone')
    return true
  }

  const pollLoop = async () => {
    if (disposed || finished) return
    try { await catchUp() } catch (error) { if (gone(error)) return }
    if (!finished && !disposed) timer = window.setTimeout(pollLoop, 1000)
  }

  const recover = async () => {
    if (disposed || finished) return
    failures += 1
    try { await catchUp() } catch (error) { if (gone(error)) return }
    if (finished || disposed) return
    if (failures >= MAX_STREAM_FAILURES) { phase('polling'); pollLoop(); return }
    phase('reconnecting')
    timer = window.setTimeout(open, BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)])
  }

  function open() {
    if (disposed || finished) return
    source = new EventSource(url(lastSeq))
    openedAt = 0
    source.onopen = () => { openedAt = Date.now(); phase('live') }
    source.onmessage = (event) => { try { accept([JSON.parse(event.data)]) } catch { /* keep-alive or malformed frame */ } }
    source.addEventListener(endEvent, (event) => { let final = null; try { final = JSON.parse(event.data) } catch { /* ignore */ } finish(final) })
    // EventSource would retry on its own from the start; close it and resume from lastSeq instead.
    source.onerror = () => {
      source.close()
      if (openedAt && Date.now() - openedAt > HEALTHY_MS) failures = 0
      if (!finished) recover()
    }
  }

  phase('connecting')
  open()
  return () => {
    disposed = true
    source?.close()
    window.clearTimeout(timer)
  }
}
