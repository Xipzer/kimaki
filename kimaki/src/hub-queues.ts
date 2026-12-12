// Fork: queues and sleeps reported to a Vocorum hub (its docs/agent-queues.md), and the hub's
// queue buttons answered.
//
//   gateway READY ─▶ POST /hub/hello {features:["delivery"]} ─ ok ─▶ PUT /hub/queues (every thread)
//   view or sleep change ─▶ (debounced) PUT /hub/queues/:thread {seq, items, left, sleep}
//   button queue:<remove|first|retry>:<item id> ─▶ deferred update (type 6), outcome started|gone
//
// The list is OpenCode's inbox as the thread views hold it, plus messages Kimaki could not
// deliver and fork messages whose thread is being made. An item's id comes from the inbox id
// (msg_discord_<message> ─▶ m<message>), so an edit or a move, which enqueue again, keep it.

import path from 'node:path'
import { createClient } from '@libsql/client'
import { Events, Routes, type ButtonInteraction } from 'discord.js'
import type { V2Event } from '@opencode/client'

import { rootSession, type Bot } from './bot.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { cancelQueuedPrompt } from './prompt.ts'
import { replaceQueued, type Submission } from './queue-plan.ts'
import { discordMessageId, queuedItems, type PendingInput } from './queue.ts'
import { oc } from './bot.ts'
import { syncCopies } from './discord-copy.ts'
import { terminalEnabled } from './terminal.ts'
import { hubJson, hubSender, transient } from './hub-sender.ts'
import { activityProducer } from './hub-activity.ts'

const logger = createLogger('QUEUES')

export const QUEUE_ACTION_PREFIX = 'queue:'
const FLUSH_MS = 300
const SLEEP_POLL_MS = 15_000
const KEEP = 500

export type QueueFrom = { kind: 'person'; userId: string; name: string } | { kind: 'agent' | 'routine' | 'button'; name: string }
export type QueuePart = { id: string; messageId?: string; from?: QueueFrom; text?: string; queuedAt: number }
// Fork (queue-merge.ts): a merged prompt lists its parts in order (at most MAX_PARTS).
export type QueueItem = QueuePart & { undelivered?: string; parts?: QueuePart[] }
type Outcome = 'delivered' | 'removed' | 'dropped'
// A part folded into a merged prompt left as delivered, with the merged item it went into.
type Left = { id: string; outcome: Outcome; thread?: string; messageId?: string; mergedInto?: string }
const MAX_PARTS = 50
type Sleep = { until: number; reason: string } | null
type Report = { seq: number; items: QueueItem[]; left: Left[]; sleep: Sleep; merge_auto?: boolean }

// A Discord message id is a snowflake (17 to 20 digits). Prompts sent from the CLI get a UUID there instead: one
// starting with digits ("msg_discord_1c32…") read as message "1", two collided, and the hub refused the whole report.
export function itemIdOf(inboxID: string): string {
  const message = inboxID.match(/^msg_discord_(\d{17,20})(?![0-9a-f-])/)
  return message ? `m${message[1]}` : inboxID.replace(/_f\d+$/, '').slice(0, 64)
}

const clip = (s: string, n: number) => s.length > n ? `${s.slice(0, n - 1)}…` : s

function bounded<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > KEEP) map.delete(map.keys().next().value!)
}

export type HubQueues = ReturnType<typeof createHubQueues>

export function createHubQueues({ hubUrl }: { hubUrl: string | null }) {
  let activity: ReturnType<typeof activityProducer> | undefined
  let bot: Bot | null = null
  let on = false
  let lastSeq = 0
  const seq = () => (lastSeq = Math.max(Date.now(), lastSeq + 1))
  const sent = new Map<string, { items: Map<string, QueueItem>; body: string }>()
  const left = new Map<string, Left[]>()
  const firstSeen = new Map<string, number>()
  // Item id -> how it left OpenCode's inbox, with the thread it was in.
  const outcomes = new Map<string, { outcome: 'delivered' | 'removed'; thread: string | null }>()
  // Messages sent with a delivery choice, by thread: a "left" may name one never listed.
  const chosen = new Map<string, string>()
  // Items being folded into a merged prompt (queue-merge.ts), with the merged item they go into,
  // and each merged item's parts as they were listed.
  const merging = new Set<string>()
  const mergedInto = new Map<string, string>()
  const partsOf = new Map<string, QueuePart[]>()
  const forks = new Map<string, Map<string, QueueItem>>()
  const undelivered = new Map<string, Map<string, QueueItem & { messageId: string }>>()
  // Threads whose inbox is being reordered: their next report waits for the move to end.
  const moving = new Set<string>()
  const timers = new Map<string, NodeJS.Timeout>()
  let sleeps = new Map<string, Sleep>()

  async function call(method: 'POST' | 'PUT', pathname: string, body: unknown) {
    if (!bot || !hubUrl) return null
    return hubJson(bot.token, `${hubUrl}${pathname}`, body, method).catch(() => null)
  }

  function fromOf(p: PendingInput): QueueFrom {
    if (p.mirror) return { kind: 'person', userId: p.mirror.userId, name: clip(p.mirror.username, 80) }
    if (p.echo && /routine/i.test(p.echo)) return { kind: 'routine', name: clip(p.username ?? 'Routine', 80) }
    return { kind: 'agent', name: clip(p.username ?? 'Kimaki', 80) }
  }

  function itemOf(p: PendingInput): QueueItem {
    const id = itemIdOf(p.inboxID)
    if (!firstSeen.has(id)) bounded(firstSeen, id, Date.now())
    const messageId = (p.messageId && discordMessageId(p.messageId)) ?? p.mirror?.messageId
    const parts = (partsOf.get(id) ?? []).filter((part) => mergedInto.get(part.id) === id).slice(0, MAX_PARTS)
    return { id, ...(messageId && { messageId }), from: fromOf(p), text: clip(p.text, 160), queuedAt: firstSeen.get(id)!, ...(parts.length > 0 && { parts }) }
  }
  const into = (id: string, outcome: Outcome) => (outcome === 'delivered' && mergedInto.get(id) ? { mergedInto: mergedInto.get(id)! } : {})

  function listOf(threadId: string): QueueItem[] {
    const view = bot?.store.getState().threads[threadId]
    const items = view ? queuedItems(view).map(itemOf) : []
    const ids = new Set(items.map((i) => i.id))
    for (const extra of [...(forks.get(threadId)?.values() ?? []), ...(undelivered.get(threadId)?.values() ?? [])]) {
      if (!ids.has(extra.id)) { items.push(extra); ids.add(extra.id) }
    }
    return items
  }

  function reportOf(threadId: string): Report {
    const items = listOf(threadId)
    const ids = new Set(items.map((i) => i.id))
    const gone = [...(sent.get(threadId)?.items.values() ?? [])].filter((i) => !ids.has(i.id))
    const out = [...(left.get(threadId) ?? [])]
    for (const item of gone) {
      if (merging.has(item.id) && !outcomes.has(item.id)) continue
      if (out.some((l) => l.id === item.id)) continue
      const outcome = outcomes.get(item.id)?.outcome ?? 'dropped'
      out.push({ id: item.id, outcome, ...into(item.id, outcome), ...(item.messageId && { messageId: item.messageId }) })
    }
    // A message sent with a choice that OpenCode took before it was ever listed.
    for (const [id, o] of outcomes) {
      if (o.thread !== threadId || ids.has(id) || out.some((l) => l.id === id) || sent.get(threadId)?.items.has(id)) continue
      const messageId = id.startsWith('m') ? id.slice(1) : null
      if (messageId && chosen.get(messageId) === threadId) { out.push({ id, outcome: o.outcome, ...into(id, o.outcome), messageId }); chosen.delete(messageId) }
    }
    // Fork (queue-merge.ts): whether the thread merges its queued messages by itself.
    const auto = bot?.features.queueMerge.isAuto(bot, threadId) ?? false
    if (out.length) left.set(threadId, out)
    return { seq: 0, items, left: out, sleep: sleeps.get(threadId) ?? null, merge_auto: auto }
  }

  function remember(threadId: string, report: Report, body: string) {
    for (const entry of report.left) if (entry.messageId) chosen.delete(entry.messageId)
    sent.set(threadId, { items: new Map(report.items.map((i) => [i.id, i])), body })
    const pending = left.get(threadId)?.filter(item => !report.left.includes(item))
    if (pending?.length) left.set(threadId, pending)
    else left.delete(threadId)
  }

  const dirty = new Set<string>()
  function flush(threadId: string) {
    timers.delete(threadId)
    if (!on || !bot || moving.has(threadId)) return
    dirty.add(threadId)
    hubSender(bot).submit('queues', { latest: true, send: async () => {
      for (const id of dirty) {
        dirty.delete(id)
        if (!await reportThread(id)) { dirty.add(id); return false }
      }
      return true
    } })
  }

  async function reportThread(threadId: string) {
    if (moving.has(threadId)) return true
    if ([...(sent.get(threadId)?.items.keys() ?? [])].some(id => merging.has(id) && !outcomes.has(id))) return false
    const report = reportOf(threadId)
    const body = JSON.stringify({ items: report.items, sleep: report.sleep, merge_auto: report.merge_auto ?? false })
    if (report.left.length === 0 && sent.get(threadId)?.body === body) return true
    if (report.left.length === 0 && !sent.has(threadId) && report.items.length === 0 && !report.sleep) return true
    report.seq = seq()
    const response = await call('PUT', `/hub/queues/${threadId}`, report)
    if (!response?.ok) return !!response && !transient(response.status)
    remember(threadId, report, body)
    return true
  }

  function changed(threadId: string, wait = FLUSH_MS) {
    if (!on || timers.has(threadId)) return
    timers.set(threadId, setTimeout(() => void flush(threadId), wait).unref())
  }

  async function readSleeps() {
    if (!bot) return
    const thread = Object.fromEntries(Object.entries(bot.store.getState().roots).map(([t, s]) => [s, t]))
    const next = new Map<string, Sleep>()
    for (const dir of [bot.dataDir, ...bot.peerDataDirs]) {
      const client = createClient({ url: `file:${path.join(dir, 'kimaki.db')}` })
      const read = await client.execute("SELECT session_id, wake_at, reason FROM session_sleeps WHERE status = 'planned'").catch((error: Error) => error)
      client.close()
      if (read instanceof Error) continue
      for (const row of read.rows) {
        const t = thread[String(row['session_id'])]
        const until = Date.parse(String(row['wake_at']))
        if (t && Number.isFinite(until)) next.set(t, { until, reason: clip(row['reason'] ? String(row['reason']) : '', 80) })
      }
    }
    const before = sleeps
    sleeps = next
    for (const t of new Set([...before.keys(), ...next.keys()])) {
      if (JSON.stringify(before.get(t) ?? null) !== JSON.stringify(next.get(t) ?? null)) changed(t)
    }
  }

  function hello() {
    if (!bot) return
    bot.outbox?.setSendOnce(undefined)
    hubSender(bot).wake()
    hubSender(bot).submit('hello', { latest: true, send: handshake })
  }

  async function handshake() {
    // Fork (hub-live.ts): the same hello offers the live run feed.
    // Fork (terminal.ts, machine-status.ts): "terminal" only while this machine's own switch is on.
    const response = await call('POST', '/hub/hello', { features: ['delivery', 'delivery-v1', 'live', 'jobs', 'send-once', 'activity-v1', 'machine-stats', 'machine-log', ...(bot?.mentions ? ['mention-links-v1'] : []), ...(terminalEnabled() ? ['terminal'] : [])] })
    if (!response?.ok) return !!response && !transient(response.status)
    const answer = await response.json().catch(() => null) as { features?: unknown; activityEpoch?:unknown; mentionLinks?:unknown } | null
    if (!answer) return false
    bot?.mentions?.update(answer.mentionLinks)
    activity?.start(Array.isArray(answer.features) && answer.features.includes('activity-v1') && answer.activityEpoch)
    bot!.outbox?.setSendOnce(Array.isArray(answer.features) && answer.features.includes('send-once'))
    on = true
    bot!.features.live.setOn(on && Array.isArray(answer?.features) && answer.features.includes('live'))
    // Fork (jobs.ts): a hub with the job routes draws its own card.
    bot!.features.jobs.setHub(on && Array.isArray(answer?.features) && answer.features.includes('jobs'))
    // Fork (discord-copy.ts, item 32): the Discord copies of this machine's hub threads.
    void syncCopies(bot!)
    await readSleeps()
    hubSender(bot!).submit('queues', { send: sweep })
    return true
  }

  async function sweep() {
    if (moving.size) return false
    const state = bot!.store.getState()
    const threads = new Set([...Object.keys(state.threads), ...sleeps.keys(), ...forks.keys(), ...undelivered.keys(), ...left.keys()])
    const reports = [...threads].map((thread) => ({ thread, report: reportOf(thread) }))
      .filter(({ report }) => report.items.length > 0 || report.sleep || report.left.length > 0)
    const body = { threads: reports.map(({ thread, report }) => ({ thread, ...report, seq: seq() })) }
    const swept = await call('PUT', '/hub/queues', body)
    if (!swept?.ok) return !!swept && !transient(swept.status)
    const result = await swept.json().catch(()=>null) as {refused?:{thread:string}[]} | null
    const refused = new Set(result?.refused?.map(item=>item.thread))
    const prior = new Map(sent)
    sent.clear()
    for (const { thread, report } of reports) {
      if (refused.has(thread)) {
        const before = prior.get(thread)
        if (before) sent.set(thread,before)
        changed(thread)
        continue
      }
      remember(thread, report, JSON.stringify({ items: report.items, sleep: report.sleep, merge_auto: report.merge_auto ?? false }))
    }
    logger.log(`hub queues: hello accepted, ${reports.length} thread(s) reported`)
    return true
  }

  // Events lost while the stream to OpenCode was down (one too large for it ends it, 16 MB): a
  // message sent with a choice, or one listed as waiting, may have been taken meanwhile. Each one
  // with no outcome is looked up in its session: found there, it was delivered.
  async function recheck() {
    const b = bot
    if (!b || !on) return
    const waiting = new Map<string, string>(chosen)
    for (const [threadId, report] of sent) for (const item of report.items.values()) if (item.messageId) waiting.set(item.messageId, threadId)
    const { roots, threads } = b.store.getState()
    for (const [messageId, threadId] of waiting) {
      const id = `m${messageId}`
      const sessionID = roots[threadId]
      if (!sessionID || outcomes.has(id) || queuedItems(threads[threadId] ?? { inbox: [] }).some((item) => item.messageId === messageId)) continue
      const found = await oc(b, 'session.message.get', (client) => client.session.message.get({ sessionID, messageID: `msg_discord_${messageId}` }))
      if (found instanceof Error) continue
      bounded(outcomes, id, { outcome: 'delivered', thread: threadId })
      logger.log(`message ${messageId} in thread ${threadId} was delivered while the stream to OpenCode was down`)
      changed(threadId)
    }
  }

  function observe(event: V2Event) {
    if (event.type === 'server.connected') return void recheck().catch((error: Error) => logger.warn('queue recheck after a reconnect', error))
    if (event.type !== 'session.inbox.delivered' && event.type !== 'session.inbox.cancelled' && event.type !== 'session.inbox.delivery.changed') return
    if (event.type === 'session.inbox.delivery.changed' && event.data.delivery !== 'steer') return
    const thread = bot?.store.getState().sessionThreads[event.data.sessionID] ?? null
    const id = itemIdOf(event.data.inboxID)
    // A cancel during a move or an edit is followed by the same id enqueued again. One folded into a
    // merged prompt runs with it: for the hub it was delivered, not removed.
    bounded(outcomes, id, { outcome: event.type === 'session.inbox.cancelled' && !merging.has(id) ? 'removed' : 'delivered', thread })
    // One the run took on its own while the merge went on did not go into the merged prompt.
    if (event.type === 'session.inbox.delivered') mergedInto.delete(id)
    if (thread) changed(thread)
  }

  async function answer(interaction: ButtonInteraction, outcome?: 'started' | 'gone') {
    await interaction.client.rest.post(Routes.interactionCallback(interaction.id, interaction.token), {
      body: { type: 6, ...(outcome && { data: { outcome } }) }, auth: false,
    }).catch((error: Error) => logger.warn(`queue action answer`, error))
  }

  // Cancel every queued item but `id` and enqueue them again in their order, behind it.
  async function moveFirst(b: Bot, threadId: string, id: string) {
    const sessionId = rootSession(b, threadId)
    if (sessionId instanceof Error) return sessionId
    const inbox = await oc(b, 'session.inbox.list', (client) => client.session.inbox.list({ sessionID: sessionId }))
    if (inbox instanceof Error) return inbox
    const queued = inbox.filter((i) => i.type === 'user' && i.delivery === 'queue')
    const at = queued.findIndex((i) => itemIdOf(i.id) === id)
    if (at <= 0) return
    const replacements: {old:string; next:Submission}[] = []
    for (const item of queued) {
      if (itemIdOf(item.id) === id || item.type !== 'user') continue
      const { text, files = [], skills = [], metadata } = item.payload
      replacements.push({old:item.id, next:{
        sessionID: sessionId, id: `${item.id.replace(/_f\d+$/, '')}_f${Date.now()}`, text, delivery: 'queue',
        files: files.map((f) => ({ uri: f.source.type === 'uri' ? f.source.uri : `data:${f.mime};base64,${f.data}`, ...(f.name && { name: f.name }) })),
        ...(skills.length > 0 && { skills: skills.map((skill) => ({ id: skill.id })) }), ...(metadata && { metadata }),
      }})
    }
    const result = await replaceQueued(b, {sessionID:sessionId, replacements})
    if (result instanceof Error) return result
  }

  async function act(b: Bot, interaction: ButtonInteraction) {
    const [action = '', id = ''] = interaction.customId.slice(QUEUE_ACTION_PREFIX.length).split(/:(.*)/s)
    const threadId = interaction.channelId
    // queue:merge:all (merge now), queue:merge:auto-on / auto-off (the thread's setting, then merge when on).
    if (action === 'merge') {
      if (!b.store.getState().roots[threadId]) return
      await answer(interaction)
      if (id === 'auto-on' || id === 'auto-off') b.features.queueMerge.setAuto(b, threadId, id === 'auto-on')
      if (id === 'auto-off') return changed(threadId)
      const merged = await b.features.queueMerge.merge(b, threadId)
      if (merged instanceof Error) logger.warn(`merge queue in ${threadId}`, merged)
      return changed(threadId)
    }
    if (!b.store.getState().roots[threadId] && !undelivered.get(threadId)?.has(id)) return
    const view = b.store.getState().threads[threadId]
    const queued = view ? queuedItems(view).find((p) => itemIdOf(p.inboxID) === id) : undefined
    const failed = undelivered.get(threadId)?.get(id)
    const forking = forks.get(threadId)?.has(id)
    const started = forking || outcomes.get(id)?.outcome === 'delivered'
    if (action === 'retry') {
      if (!failed) return answer(interaction, queued || started ? 'started' : 'gone')
      await answer(interaction)
      undelivered.get(threadId)!.delete(id)
      changed(threadId)
      const message = await interaction.channel?.messages.fetch(failed.messageId).catch(() => null)
      if (message) b.features.ingress.redeliver(b, message)
      return
    }
    if (action === 'remove' && failed) {
      await answer(interaction)
      undelivered.get(threadId)!.delete(id)
      left.set(threadId, [...(left.get(threadId) ?? []), { id, outcome: 'removed', messageId: failed.messageId }])
      return changed(threadId)
    }
    if (!queued) return answer(interaction, started ? 'started' : 'gone')
    await answer(interaction)
    if (action === 'remove') {
      const result = await cancelQueuedPrompt(b, { threadId, inboxID: queued.inboxID })
      if (result instanceof Error) logger.warn(`remove ${id} from ${threadId}`, result)
      return
    }
    if (action !== 'first') return
    moving.add(threadId)
    const result = await moveFirst(b, threadId, id).finally(() => moving.delete(threadId))
    if (result instanceof Error) logger.warn(`move ${id} first in ${threadId}`, result)
    // The moved items were cancelled and enqueued again: they did not leave.
    for (const p of queuedItems(b.store.getState().threads[threadId] ?? { inbox: [] })) {
      const o = outcomes.get(itemIdOf(p.inboxID))
      if (o?.outcome === 'removed') outcomes.delete(itemIdOf(p.inboxID))
    }
    changed(threadId)
  }

  return {
    start(b: Bot) {
      bot = b
      if (!hubUrl) return () => undefined
      const onReady = () => void hello()
      activity = activityProducer(b,hello)
      b.discord.on(Events.ShardReady, onReady)
      b.discord.on(Events.ShardResume, onReady)
      const reset = () => b.outbox?.setSendOnce(undefined)
      b.discord.on(Events.ShardDisconnect, reset)
      if (b.discord.isReady()) onReady()
      const off = b.opencode.subscribe(observe)
      let views = b.store.getState().threads
      const unsubscribe = b.store.subscribe((state) => {
        if (state.threads === views) return
        activity?.changed()
        const before = views
        views = state.threads
        for (const [t, v] of Object.entries(state.threads)) if (before[t]?.inbox !== v.inbox) changed(t)
      })
      const poll = setInterval(() => void (on && readSleeps()), SLEEP_POLL_MS)
      poll.unref()
      return () => {
        on = false
        activity?.stop()
        hubSender(b).stop()
        b.discord.off(Events.ShardReady, onReady)
        b.discord.off(Events.ShardResume, onReady)
        b.discord.off(Events.ShardDisconnect, reset)
        off(); unsubscribe(); clearInterval(poll)
        for (const t of timers.values()) clearTimeout(t)
        timers.clear()
      }
    },
    // The features this bot takes changed (the terminal switch): said again.
    rehello() {
      if (bot && hubUrl) void hello()
    },
    settingChanged(threadId: string) {
      if (on) changed(threadId)
    },
    merging(ids: readonly string[], merged?: { threadId: string; into: string }) {
      for (const inboxID of ids) merging.add(itemIdOf(inboxID))
      while (merging.size > KEEP) merging.delete(merging.values().next().value!)
      if (!merged) return
      const into = itemIdOf(merged.into)
      // The thread's view drops them as the merge starts: what the hub was last sent lists them too.
      const listed = new Map([...(sent.get(merged.threadId)?.items.values() ?? []), ...listOf(merged.threadId)].map((item) => [item.id, item]))
      const parts: QueuePart[] = []
      for (const inboxID of ids) {
        const id = itemIdOf(inboxID)
        bounded(mergedInto, id, into)
        const item = listed.get(id)
        if (item) parts.push({ id, ...(item.messageId && { messageId: item.messageId }), ...(item.from && { from: item.from }), ...(item.text !== undefined && { text: item.text }), queuedAt: item.queuedAt })
      }
      bounded(partsOf, into, parts)
    },
    // A message sent with a choice: its outcome is reported even if it was never listed.
    chose(threadId: string, messageId: string) {
      if (!on) return
      bounded(chosen, messageId, threadId)
    },
    forking(threadId: string, messageId: string) {
      if (!on) return
      const map = forks.get(threadId) ?? new Map<string, QueueItem>()
      map.set(`m${messageId}`, { id: `m${messageId}`, messageId, queuedAt: Date.now() })
      forks.set(threadId, map)
      changed(threadId, 0)
    },
    forked(threadId: string, messageId: string, thread: string | null) {
      forks.get(threadId)?.delete(`m${messageId}`)
      if (thread) left.set(threadId, [...(left.get(threadId) ?? []), { id: `m${messageId}`, outcome: 'delivered', thread, messageId }])
      changed(threadId, 0)
    },
    undelivered(threadId: string, messageId: string, reason: string) {
      if (!on) return
      const map = undelivered.get(threadId) ?? new Map()
      map.set(`m${messageId}`, { id: `m${messageId}`, messageId, queuedAt: Date.now(), undelivered: clip(reason, 80) })
      undelivered.set(threadId, map)
      forks.get(threadId)?.delete(`m${messageId}`)
      changed(threadId, 0)
    },
    sleepChanged: () => void (on && readSleeps()),
    act,
  }
}

export const queueActionRoutes: InteractionRoutes = {
  buttons: { [QUEUE_ACTION_PREFIX]: (bot, interaction) => bot.features.queues.act(bot, interaction) },
}
