// Fork (idea 26): a live job card. A script beside a long job reports its progress with no model turn:
//
//   kimaki job set --id dl --label 'Qwen4 downloads' --value 33.2 --max 304.5 --unit GB   (every 15-30 s)
//        ─▶ this bot: one card message in the session's thread, edited in place (at most every 10 s)
//        ─▶ the other chat's bot (mirrored): the same card in its thread
//        ─▶ on a hub with the "jobs" feature (/hub/hello): PUT /hub/jobs/<thread>/<id>, the data of Vocorum's own
//           card, drawn in place of this bot's message there (message_id)
//   no update for stale_after_s (120) ─▶ close as stale with the last reported progress, without waking the model
//   kimaki job done --id dl [--failed 'why'] [--wake] ─▶ final text; --wake prompts the session once
//
// Cards survive a restart (<dataDir>/jobs.json): the same message goes on being edited.

import { readState, saveState } from './fork-state.ts'
import path from 'node:path'
import { MessageFlags } from 'discord.js'

import { fetchConversation, oc, type Bot } from './bot.ts'
import { copyAllowed } from './discord-copy.ts'
import { ConfigError } from './errors.ts'
import { createLogger } from './logger.ts'
import { hubJson, hubSender, transient } from './hub-sender.ts'
import { fanOutToPeers } from './mirror.ts'
import { send } from './prompt.ts'

const logger = createLogger('JOBS')

export const JOB_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const EDIT_EVERY_MS = 10_000
const DEFAULT_STALE_S = 120
const KEEP_ENDED_MS = 24 * 3_600_000
const BAR_CELLS = 10

export type JobState = 'running' | 'stalled' | 'done' | 'failed'
export type Job = {
  id: string
  sessionId: string
  label: string
  value: number | null
  max: number | null
  unit: string | null
  detail: string | null
  state: JobState
  reason: string | null
  startedAt: number
  updatedAt: number
  endedAt: number | null
  staleAfterS: number
  // A late heartbeat can resume an expired card, never one closed by the producer.
  expired?: true
  // Persist a terminal update until the hub acknowledges it, including across a restart before hello.
  pendingClose?: true
  // This bot's copy of the card.
  threadId: string
  messageId: string | null
}

export type JobInput = {
  id: string
  sessionId: string
  label?: string
  value?: number
  max?: number
  unit?: string
  detail?: string
  staleAfterS?: number
  mirrored?: boolean
}

const number = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(Math.abs(n) < 10 ? 2 : 1).replace(/\.?0+$/, ''))

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

export function progressLine(job: Pick<Job, 'value' | 'max' | 'unit'>): string {
  const unit = job.unit ? ` ${job.unit}` : ''
  if (job.value === null) return ''
  if (job.max === null || job.max <= 0) return `${number(job.value)}${unit}`
  const ratio = Math.min(1, Math.max(0, job.value / job.max))
  const filled = Math.round(ratio * BAR_CELLS)
  return `${number(job.value)} of ${number(job.max)}${unit} · ${Math.floor(ratio * 100)}% ${'▰'.repeat(filled)}${'▱'.repeat(BAR_CELLS - filled)}`
}

// The card as text: what Discord shows, and the fallback under Vocorum's own card.
export function cardText(job: Job): string {
  const parts = [`**${job.label}**`, progressLine(job), job.detail ?? ''].filter(Boolean)
  const stamp = Math.round(job.updatedAt / 1000)
  if (job.state === 'running') return `${parts.join(' · ')} · updated <t:${stamp}:R>`
  if (job.expired) return `${parts.join(' · ')} · ended as stale, last update <t:${stamp}:R>`
  if (job.state === 'stalled') return `⚠ ${parts.join(' · ')} · stalled, last update <t:${stamp}:t> (<t:${stamp}:R>)`
  const took = duration((job.endedAt ?? job.updatedAt) - job.startedAt)
  if (job.state === 'done') return `✓ ${parts.join(' · ')} · done in ${took}`
  return `✗ ${parts.join(' · ')} · failed after ${took}${job.reason ? `: ${job.reason}` : ''}`
}

// What a hub gets for its own card (the hub's contract: live-job-card-contract.md). Times are the hub's own;
// `at` only orders this machine's updates.
export function hubBody(job: Job) {
  return {
    label: job.label, state: job.state, value: job.value, max: job.max !== null && job.max > 0 ? job.max : null, unit: job.unit, detail: job.detail,
    error: job.reason, stale_after_s: Math.round(job.staleAfterS), ...(job.messageId && { message_id: job.messageId }), at: job.endedAt ?? job.updatedAt,
  }
}

type Card = { job: Job; lastEditAt: number; editTimer: ReturnType<typeof setTimeout> | null; staleTimer: ReturnType<typeof setTimeout> | null; writing: Promise<void>; shown: string | null }

// Tests shorten both: KIMAKI_JOB_EDIT_EVERY_MS, KIMAKI_JOB_MIN_STALE_S.
const envNumber = (name: string, fallback: number) => (/^\d+(\.\d+)?$/.test(process.env[name] ?? '') ? Number(process.env[name]) : fallback)

export function createJobs({ editEveryMs = envNumber('KIMAKI_JOB_EDIT_EVERY_MS', EDIT_EVERY_MS), minStaleS = envNumber('KIMAKI_JOB_MIN_STALE_S', 30), now = Date.now }: { editEveryMs?: number; minStaleS?: number; now?: () => number } = {}) {
  const cards = new Map<string, Card>()
  let bot: Bot | null = null
  let hubJobs = false
  const key = (sessionId: string, id: string) => `${sessionId}:${id}`
  const file = () => path.join(bot!.dataDir, 'jobs.json')

  function save() {
    if (!bot) return
    const kept = [...cards.values()].map((card) => card.job).filter((job) => job.endedAt === null || job.pendingClose || now() - job.endedAt < KEEP_ENDED_MS)
    saveState(file(), kept)
  }

  async function write(card: Card): Promise<void> {
    const b = bot
    if (!b) return
    const { job } = card
    const content = cardText(job)
    if (content === card.shown) return
    // Fork (discord-copy.ts): with the Discord copy off the card lives on the hub only.
    if (!copyAllowed(b, job.threadId)) return
    const thread = await fetchConversation(b, job.threadId)
    if (thread instanceof Error) return void logger.warn(`job ${job.id}: thread ${job.threadId}`, thread)
    card.lastEditAt = now()
    if (job.messageId) {
      const edited = await thread.messages.edit(job.messageId, { content, allowedMentions: { parse: [] } }).catch((error: Error) => error)
      if (!(edited instanceof Error)) return void (card.shown = content)
      // The card was deleted: a new one is posted.
      if ('code' in edited && edited.code === 10008) job.messageId = null
      else return void logger.warn(`job ${job.id}: edit failed`, edited)
    }
    const posted = await thread.send({ content, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications }).catch((error: Error) => error)
    if (posted instanceof Error) return void logger.warn(`job ${job.id}: post failed`, posted)
    job.messageId = posted.id
    card.shown = content
    save()
  }

  // On a hub that has the job routes: the data of Vocorum's card. Sent on every change, also when the text card
  // could not be posted, so the hub's own stall check sees every update.
  function publish(job: Job, method: 'PUT' | 'DELETE' = 'PUT') {
    const b = bot
    if (!b?.hubGateway || !hubJobs) return
    const route = `/hub/jobs/${job.threadId}/${encodeURIComponent(job.id)}`
    const body = method === 'PUT' ? hubBody(job) : undefined
    hubSender(b).submit(route, { latest: method === 'PUT', send: async () => {
      const response = await hubJson(b.token, `${b.hubGateway}${route}`, body, method)
      if (response.ok && job.pendingClose && body?.at === job.endedAt && body.state === job.state) {
        delete job.pendingClose
        save()
      }
      return !transient(response.status)
    } })
  }

  function render(card: Card, { atOnce = false }: { atOnce?: boolean } = {}) {
    if (card.editTimer) {
      if (!atOnce) return
      clearTimeout(card.editTimer)
      card.editTimer = null
    }
    const wait = atOnce ? 0 : Math.max(0, card.lastEditAt + editEveryMs - now())
    const run = () => {
      card.editTimer = null
      card.writing = card.writing.then(() => write(card)).catch((error: Error) => logger.warn(`job ${card.job.id}`, error))
    }
    if (wait === 0) run()
    else card.editTimer = setTimeout(run, wait)
  }

  // A change of the job: the text card (paced), and the hub at once. The hub's first word of a job carries the
  // card's message id, so it waits for the post (and goes without one if the post failed).
  function changed(card: Card, { atOnce = false }: { atOnce?: boolean } = {}) {
    render(card, { atOnce })
    if (card.job.messageId) publish(card.job)
    else card.writing = card.writing.then(() => publish(card.job))
  }

  function finish(card: Card, failed?: string) {
    const { job } = card
    job.state = failed === undefined ? 'done' : 'failed'
    job.reason = failed?.replace(/\s+/g, ' ').trim().slice(0, 200) || null
    job.endedAt = now()
    if (bot?.hubGateway) job.pendingClose = true
    if (job.state === 'done' && job.max !== null && (job.value === null || job.value < job.max)) job.value = job.max
    if (card.staleTimer) clearTimeout(card.staleTimer)
    card.staleTimer = null
    save()
    changed(card, { atOnce: true })
    return job.endedAt
  }

  function arm(card: Card) {
    if (card.staleTimer) clearTimeout(card.staleTimer)
    card.staleTimer = null
    const { job } = card
    if (job.endedAt !== null) return
    const left = job.updatedAt + job.staleAfterS * 1000 - now()
    if (left > 0 && job.state !== 'stalled') {
      card.staleTimer = setTimeout(() => arm(card), left)
      return
    }
    // Older releases left 'stalled' open forever. Both bots own a timer so an
    // expired peer never sends a late close that races the origin's next update.
    job.expired = true
    finish(card, `stale: no update for ${job.staleAfterS}s`)
    logger.log(`job ${job.id} in thread ${job.threadId} ended as stale`)
  }

  function threadOf(b: Bot, sessionId: string): string | undefined {
    return b.store.getState().sessionThreads[sessionId]
  }

  return {
    start(b: Bot): () => void {
      bot = b
      try {
        for (const job of readState(file()) as Job[]) {
          const card: Card = { job, lastEditAt: 0, editTimer: null, staleTimer: null, writing: Promise.resolve(), shown: null }
          cards.set(key(job.sessionId, job.id), card)
        }
      } catch {
        // No cards yet.
      }
      // Expiring an overdue card saves the map. Load every row before the first save.
      for (const card of cards.values()) arm(card)
      return () => {
        for (const card of cards.values()) {
          if (card.editTimer) clearTimeout(card.editTimer)
          if (card.staleTimer) clearTimeout(card.staleTimer)
        }
        bot = null
      }
    },

    set(b: Bot, input: JobInput): ConfigError | { id: string; state: JobState; threadId: string } {
      if (!JOB_ID.test(input.id)) return new ConfigError({ reason: 'A job id is 1 to 32 of a-z, 0-9 and -' })
      const threadId = threadOf(b, input.sessionId)
      if (!threadId) return new ConfigError({ reason: 'No thread for this session here' })
      const k = key(input.sessionId, input.id)
      let card = cards.get(k)
      const fresh = !card || (card.job.endedAt !== null && !card.job.expired)
      if (fresh) {
        if (!input.label?.trim()) return new ConfigError({ reason: 'The first kimaki job set of a job needs --label' })
        const job: Job = {
          id: input.id, sessionId: input.sessionId, label: input.label.trim().slice(0, 80), value: null, max: null, unit: null, detail: null,
          state: 'running', reason: null, startedAt: now(), updatedAt: now(), endedAt: null, staleAfterS: DEFAULT_STALE_S, threadId, messageId: null,
        }
        card = { job, lastEditAt: 0, editTimer: null, staleTimer: null, writing: Promise.resolve(), shown: null }
        cards.set(k, card)
      }
      const { job } = card!
      const resumed = job.expired === true
      delete job.expired
      delete job.pendingClose
      job.endedAt = null
      job.reason = null
      if (input.label?.trim()) job.label = input.label.trim().slice(0, 80)
      if (input.value !== undefined) job.value = input.value
      if (input.max !== undefined) job.max = input.max
      if (input.unit !== undefined) job.unit = input.unit.trim().slice(0, 12) || null
      if (input.detail !== undefined) job.detail = input.detail.replace(/\s+/g, ' ').trim().slice(0, 120) || null
      if (input.staleAfterS !== undefined) job.staleAfterS = Math.min(3600, Math.max(minStaleS, input.staleAfterS))
      job.updatedAt = now()
      job.state = 'running'
      job.threadId = threadId
      arm(card!)
      save()
      changed(card!, { atOnce: fresh || resumed })
      if (!input.mirrored) fanOutToPeers(b, 'job.set', { ...input, mirrored: true })
      return { id: job.id, state: job.state, threadId }
    },

    async done(b: Bot, input: { id: string; sessionId: string; failed?: string; wake?: boolean; mirrored?: boolean }): Promise<ConfigError | { id: string; state: JobState }> {
      const card = cards.get(key(input.sessionId, input.id))
      if (!card || card.job.endedAt !== null) return input.mirrored ? { id: input.id, state: 'done' } : new ConfigError({ reason: `No running job "${input.id}" in this thread` })
      const { job } = card
      const endedAt = finish(card, input.failed)
      if (input.mirrored) return { id: job.id, state: job.state }
      fanOutToPeers(b, 'job.done', { ...input, wake: false, mirrored: true })
      logger.log(`job ${job.id} in thread ${job.threadId} ${job.state}${input.wake ? ', waking the session' : ''}`)
      if (input.wake) {
        const line = job.state === 'done' ? `finished in ${duration(endedAt - job.startedAt)}` : `failed after ${duration(endedAt - job.startedAt)}${job.reason ? `: ${job.reason}` : ''}`
        // Waits for a running turn instead of stopping it.
        const woken = await send(b, { threadId: job.threadId, prompt: `Your job "${job.label}" (${job.id}) ${line}. Carry on from there.\nqueue` }, { username: 'job' })
        if (woken instanceof Error) logger.warn(`job ${job.id}: wake failed`, woken)
      }
      return { id: job.id, state: job.state }
    },

    // A card started by mistake: the message goes, and the hub forgets the job.
    async remove(b: Bot, input: { id: string; sessionId: string; mirrored?: boolean }): Promise<ConfigError | { id: string; removed: boolean }> {
      const k = key(input.sessionId, input.id)
      const card = cards.get(k)
      if (!card) return input.mirrored ? { id: input.id, removed: false } : new ConfigError({ reason: `No job "${input.id}" in this thread` })
      if (card.editTimer) clearTimeout(card.editTimer)
      if (card.staleTimer) clearTimeout(card.staleTimer)
      cards.delete(k)
      save()
      await card.writing
      const { job } = card
      if (job.messageId) {
        const thread = await fetchConversation(b, job.threadId)
        if (!(thread instanceof Error)) await thread.messages.delete(job.messageId).catch((error: Error) => logger.warn(`job ${job.id}: delete failed`, error))
      }
      publish(job, 'DELETE')
      if (!input.mirrored) fanOutToPeers(b, 'job.remove', { ...input, mirrored: true })
      return { id: job.id, removed: true }
    },

    // The hub said (in its hello answer) whether it has the job routes.
    setHub(on: boolean) {
      const was = hubJobs
      hubJobs = on
      // Jobs that started before the hub was known (or while it was away) are sent now.
      if (on && !was) for (const { job } of cards.values()) if (job.endedAt === null || job.pendingClose) publish(job)
    },

    list(sessionId?: string): Job[] {
      return [...cards.values()].map((card) => card.job).filter((job) => !sessionId || job.sessionId === sessionId)
    },

    // Tests: everything written so far.
    async settled(): Promise<void> {
      await Promise.all([...cards.values()].map((card) => card.writing))
    },
  }
}

export type Jobs = ReturnType<typeof createJobs>

export const JOB_INSTRUCTION_KEY = 'kimaki-jobs'
export const JOB_INSTRUCTIONS = [
  'Live job card: for a job that will run longer than about 2 minutes and has a number to report (a download, a copy, a',
  'training run, a test count), show its progress without a model turn, so the person never has to ask for status. Beside',
  "the job, run a small loop (every 15 to 30 s) that calls `kimaki job set --id <name> --label '<what>' --value <n> --max <n>",
  "--unit <unit> [--detail '<text>']`: the first call posts one card in this thread, later calls with the same id update it",
  'in place. Start reporting when work starts, not at 0% while waiting for admission. In the same cleanup step that',
  "stops the work (including SIGTERM, retirement or supersession), stop the loop and run `kimaki job done --id <name>`",
  "(add `--failed '<why>'` if unfinished, `--wake` to be prompted). Use a trap or finally. After 120s without updates",
  'the card closes as stale; set `--stale-after <seconds>` if it needs longer.',
].join('\n')

// Every session learns the card once (per process: one read, and a write only when the text is new).
const told = new WeakMap<object, Set<string>>()
export async function syncJobInstructions(bot: Bot, sessionId: string): Promise<void> {
  const seen = told.get(bot) ?? new Set<string>()
  told.set(bot, seen)
  if (seen.has(sessionId)) return
  seen.add(sessionId)
  const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
  if (listed instanceof Error) return void seen.delete(sessionId)
  // Already told: in its own entry, or with the session's first instructions (sessions.ts).
  if (listed.some((entry) => typeof entry.value === 'string' && entry.value.includes(JOB_INSTRUCTIONS))) return
  const put = await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: JOB_INSTRUCTION_KEY, value: JOB_INSTRUCTIONS }))
  if (put instanceof Error) {
    seen.delete(sessionId)
    logger.warn(`job instructions of ${sessionId}`, put)
  }
}
