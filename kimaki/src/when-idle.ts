// Fork: instruction entries are written between runs. A write while the session runs (or while a prompt waits
// behind a run) adds a message mid-turn and delays the prompt it rides on, which broke queued prompts.

import type { Bot } from './bot.ts'
import { isBusy } from './thread-reducer.ts'

const pending = new WeakMap<object, Map<string, Array<() => Promise<void>>>>()

const busy = (bot: Pick<Bot, 'store'>, threadId: string) => {
  const view = bot.store.getState().threads[threadId]
  return !!view && isBusy(view)
}

// Runs `work` now when the thread's session is idle (awaited), otherwise once after its run ends (not awaited).
export async function whenIdle(bot: Pick<Bot, 'store'>, threadId: string, work: () => Promise<void>): Promise<void> {
  if (!busy(bot, threadId)) return work()
  const waiting = pending.get(bot) ?? new Map<string, Array<() => Promise<void>>>()
  pending.set(bot, waiting)
  const queue = waiting.get(threadId)
  if (queue) return void queue.push(work)
  waiting.set(threadId, [work])
  const unsubscribe = bot.store.subscribe(() => {
    if (busy(bot, threadId)) return
    unsubscribe()
    const jobs = waiting.get(threadId) ?? []
    waiting.delete(threadId)
    void (async () => { for (const job of jobs) await job().catch(() => undefined) })()
  })
}
