import type { ThreadEvent } from './thread-reducer.ts'

type InboxItem = Extract<ThreadEvent, { type: 'session.inbox.enqueued' }>['data']['item']

// A scheduled steer carries its own public line. Do not reconstruct it from
// the prompt: the latter can contain instructions the echo does not show.
export function peerRoutineEcho(item: InboxItem, threadId: string, home: string | null): string | null {
  if (!home || item.type !== 'user' || item.delivery !== 'steer') return null
  const d = item.payload.metadata?.['discord']
  if (!d || typeof d !== 'object' || Array.isArray(d) || d['threadId'] !== threadId || typeof d['home'] !== 'string' || !d['home'] || d['home'] === home) return null
  const echo = d['echo']
  return typeof echo === 'string' && /^-# » \*\*routine #\d+:/.test(echo) ? echo : null
}

// The first snapshot may already be empty. Fold only the recorded enqueues
// that carry a peer routine's line, once, before any live event can arrive.
export function heldRoutineReceipts(events: readonly ThreadEvent[], sessionId: string, threadId: string, home: string | null): ThreadEvent[] {
  const seen = new Set<string>()
  return events.filter(e => {
    if (e.type !== 'session.inbox.enqueued' || e.data.sessionID !== sessionId) return false
    const { item, inboxID } = e.data
    if (seen.has(inboxID) || !peerRoutineEcho(item, threadId, home)) return false
    seen.add(inboxID)
    return true
  })
}
