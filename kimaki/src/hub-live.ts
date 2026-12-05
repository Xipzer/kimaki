// Fork: a root run's reasoning and tool progress, live to a Vocorum hub (its docs/live-runs.md).
//
//   reasoning.started/delta ─┐
//   tool input/called/progress/success/failed ─┼─▶ per-thread state ─▶ PUT /hub/live/:thread
//   execution end ───────────┘                     (one in flight; the next carries all newer)
//
// Reasoning goes as deltas from the length the hub last answered; a 409 sends it whole. The run
// ends with reasoning: null and tools: []. Nothing here touches Discord or the thread's messages.

import type { V2Event } from '@opencode/client'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('LIVE')

const PROGRESS_CHARS = 4_000
const TOOLS_KEPT = 50

type Tool = { id: string; name: string; title?: string; status: 'running' | 'done' | 'failed'; progress?: string; called?: boolean }
type Run = {
  run: string
  block: string | null
  text: string
  // What the hub holds of `text` (its last answer), or null to send it whole.
  hubLength: number | null
  tools: Map<string, Tool>
  toolsDirty: boolean
  reasoningDirty: boolean
  ended: boolean
  inFlight: boolean
  again: boolean
}

function titleOf(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined
  for (const key of ['description', 'command', 'filePath', 'path', 'pattern', 'url', 'query']) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value.replace(/\s+/g, ' ').slice(0, 200)
  }
  return undefined
}

export function liveTools(tools: Iterable<Tool>): Array<Omit<Tool, 'called'>> {
  return [...tools].filter((tool) => tool.called).map(({ called: _called, ...tool }) => tool)
}

function progressOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const output = metadata?.['output']
  return typeof output === 'string' && output ? output.slice(-PROGRESS_CHARS) : undefined
}

export function createHubLive({ hubUrl }: { hubUrl: string | null }) {
  let bot: Bot | null = null
  let on = false
  let lastSeq = 0
  const seq = () => (lastSeq = Math.max(Date.now(), lastSeq + 1))
  const runs = new Map<string, Run>()

  async function flush(thread: string) {
    const r = runs.get(thread)
    if (!r || !bot || !hubUrl || !on) return
    if (r.inFlight) { r.again = true; return }
    if (!r.reasoningDirty && !r.toolsDirty && !r.ended) return
    r.inFlight = true
    r.again = false
    const offset = r.hubLength ?? 0
    const body: Record<string, unknown> = { seq: seq(), run: r.run }
    if (r.ended) Object.assign(body, { reasoning: null, tools: [] })
    else {
      if (r.reasoningDirty && r.block) body['reasoning'] = { block: r.block, offset, text: r.text.slice(offset) }
      // A tool whose input is still streaming has no title yet: shown once it is called, never as a bare name
      // (one whose call was cut off by a retry never is).
      if (r.toolsDirty) body['tools'] = liveTools(r.tools.values())
    }
    r.reasoningDirty = false
    r.toolsDirty = false
    const response = await fetch(`${hubUrl}/hub/live/${thread}`, {
      method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    }).catch((error: Error) => error)
    r.inFlight = false
    if (response instanceof Error || !response.ok) {
      if (!(response instanceof Error) && response.status === 409) { r.hubLength = null; r.reasoningDirty = true }
      else if (!(response instanceof Error) && response.status === 403) { runs.delete(thread); return }
      else { logger.warn(`live ${thread}: ${response instanceof Error ? response.message : response.status}`); r.reasoningDirty ||= 'reasoning' in body; r.toolsDirty ||= 'tools' in body }
    } else {
      const answer = await response.json().catch(() => null) as { length?: unknown } | null
      if (body['reasoning'] && typeof answer?.length === 'number') r.hubLength = answer.length
    }
    if (r.ended && !r.inFlight && !r.again) { if (runs.get(thread) === r) runs.delete(thread); return }
    if (r.again || r.reasoningDirty || r.toolsDirty) void flush(thread)
  }

  function runOf(thread: string, at: string): Run {
    let r = runs.get(thread)
    if (!r || r.ended) {
      r = { run: at, block: null, text: '', hubLength: null, tools: new Map(), toolsDirty: false, reasoningDirty: false, ended: false, inFlight: false, again: false }
      runs.set(thread, r)
    }
    return r
  }

  function observe(event: V2Event) {
    if (!bot || !on) return
    const data = (event as { data?: { sessionID?: string } }).data
    const sessionId = data?.sessionID
    if (!sessionId) return
    const thread = bot.store.getState().sessionThreads[sessionId]
    // Root runs only: a subagent's steps show through its own tool line.
    if (!thread || bot.store.getState().roots[thread] !== sessionId) return
    switch (event.type) {
      case 'session.execution.started': {
        const r = runs.get(thread)
        if (r && !r.ended) return
        runOf(thread, event.id)
        return
      }
      case 'session.reasoning.started': {
        const r = runOf(thread, event.id)
        r.block = `${event.data.assistantMessageID}:${event.data.ordinal}`
        r.text = ''
        r.hubLength = null
        r.reasoningDirty = true
        return void flush(thread)
      }
      case 'session.reasoning.delta': {
        const r = runs.get(thread)
        if (!r || r.block !== `${event.data.assistantMessageID}:${event.data.ordinal}`) return
        r.text += event.data.delta
        r.reasoningDirty = true
        return void flush(thread)
      }
      case 'session.tool.input.started': {
        const r = runOf(thread, event.id)
        r.tools.set(event.data.id, { id: event.data.id, name: event.data.name, status: 'running' })
        while (r.tools.size > TOOLS_KEPT) r.tools.delete(r.tools.keys().next().value!)
        r.toolsDirty = true
        return void flush(thread)
      }
      case 'session.tool.called':
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed': {
        const r = runs.get(thread)
        const tool = r?.tools.get(event.data.id)
        if (!r || !tool) return
        if (event.type === 'session.tool.called') { tool.called = true; const title = titleOf(event.data.input); if (title) tool.title = title }
        if (event.type === 'session.tool.progress') { const progress = progressOf(event.data.metadata); if (progress) tool.progress = progress }
        if (event.type === 'session.tool.success') tool.status = 'done'
        if (event.type === 'session.tool.failed') tool.status = 'failed'
        r.toolsDirty = true
        return void flush(thread)
      }
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const r = runs.get(thread)
        if (!r) return
        r.ended = true
        return void flush(thread)
      }
    }
  }

  return {
    // The hello said "live" and the hub took it.
    setOn(value: boolean) { on = value && !!hubUrl; if (!on) runs.clear() },
    start(b: Bot) {
      bot = b
      if (!hubUrl) return () => undefined
      const off = b.opencode.subscribe(observe)
      return () => { on = false; off(); runs.clear() }
    },
  }
}

export type HubLive = ReturnType<typeof createHubLive>
