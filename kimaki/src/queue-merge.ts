// Fork (idea 1, his digest answer 9 on 5 Dec 2026): folding a thread's queued messages into one
// prompt is his choice, never forced: /merge-queue, `kimaki session queue merge`, the hub's queue
// button `queue:merge:all`, or a thread's auto setting kept here (on: whenever two or more wait).
//
//   his action ──▶ mergeQueue (prompt.ts) ──▶ cancel each queued item ─▶ one queued prompt
//   auto on    ──▶ store change with 2+ queued items, 0.5 s quiet ─▶ the same

import fs from 'node:fs'
import path from 'node:path'

import type { Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { mergeQueue } from './prompt.ts'
import { queuedItems } from './queue.ts'

const logger = createLogger('QUEUE')
const QUIET_MS = 500

export function createQueueMerge({ quietMs = QUIET_MS }: { quietMs?: number } = {}) {
  let onChange: (threadId: string) => void = () => undefined
  let auto: Set<string> | null = null
  const file = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'queue-merge.json')
  const autoThreads = (bot: Pick<Bot, 'dataDir'>): Set<string> => {
    if (auto) return auto
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(file(bot), 'utf8'))
      const threads = saved && typeof saved === 'object' ? (saved as { auto?: unknown }).auto : null
      auto = new Set(Array.isArray(threads) ? threads.filter((id): id is string => typeof id === 'string' && /^\d{1,20}$/.test(id)) : [])
    } catch {
      auto = new Set()
    }
    return auto
  }
  const timers = new Map<string, NodeJS.Timeout>()
  const running = new Set<string>()

  async function merge(bot: Bot, threadId: string) {
    if (running.has(threadId)) return { merged: 0, ids: [] }
    running.add(threadId)
    try {
      return await mergeQueue(bot, { threadId })
    } finally {
      running.delete(threadId)
    }
  }

  return {
    isAuto: (bot: Pick<Bot, 'dataDir'>, threadId: string) => autoThreads(bot).has(threadId),
    setAuto(bot: Pick<Bot, 'dataDir'>, threadId: string, on: boolean) {
      const threads = autoThreads(bot)
      if (on === threads.has(threadId)) return
      if (on) threads.add(threadId)
      else threads.delete(threadId)
      const temp = `${file(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify({ auto: [...threads] }), { mode: 0o600 })
      fs.renameSync(temp, file(bot))
      logger.log(`auto merge of queued messages ${on ? 'on' : 'off'} in thread ${threadId}`)
      onChange(threadId)
    },
    merge,
    start(bot: Bot): () => void {
      // The hub's queue report carries the setting: a change reports the thread again.
      onChange = (threadId) => bot.features.queues.settingChanged(threadId)
      let views = bot.store.getState().threads
      const unsubscribe = bot.store.subscribe((state) => {
        if (state.threads === views) return
        const before = views
        views = state.threads
        for (const threadId of autoThreads(bot)) {
          const view = state.threads[threadId]
          if (!view || view === before[threadId] || queuedItems(view).length < 2 || timers.has(threadId)) continue
          const timer = setTimeout(() => {
            timers.delete(threadId)
            const now = bot.store.getState().threads[threadId]
            if (!now || queuedItems(now).length < 2) return
            void merge(bot, threadId).then((result) => {
              if (result instanceof Error) logger.warn(`auto merge in thread ${threadId}`, result)
            })
          }, quietMs)
          timer.unref()
          timers.set(threadId, timer)
        }
      })
      return () => {
        unsubscribe()
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
      }
    },
  }
}

export type QueueMerge = ReturnType<typeof createQueueMerge>
