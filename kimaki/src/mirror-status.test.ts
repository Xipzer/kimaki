// Fork: a hub loses the bot's presence on a fresh gateway session, even if its threads stay busy.
import { ActivityType, Client, Events, type PresenceData } from 'discord.js'
import { afterEach, expect, test, vi } from 'vitest'

import { watchHubStatus } from './mirror.ts'
import { createBotStore } from './store.ts'
import { emptyView } from './thread-reducer.ts'

function statusClient(hubUrl: string | null = 'https://hub.example') {
  const discord = new Client({ intents: [], sweepers: {} })
  const setPresence = vi.fn<(data: PresenceData) => void>()
  Object.defineProperty(discord, 'user', { value: { setPresence } })
  return { hubUrl, discord, store: createBotStore(), setPresence }
}

function busyView(sessionId: string) {
  const view = emptyView({ sessionId, channelId: 'channel', directory: '.', isNew: false, coordinator: false })
  return { ...view, children: { child: { running: true, background: true, description: '', agent: 'general' } } }
}

afterEach(() => { vi.useRealTimers() })

test.each([false, true])('a fresh READY restores an unchanged activity (busy: %s)', (busy) => {
  const bot = statusClient()
  if (busy) bot.store.setState({ threads: { a: busyView('a'), b: busyView('b') } })
  const activities = [{ type: ActivityType.Custom, name: 'Custom Status', state: busy ? 'Working in 2 threads' : 'Idle' }]
  const stop = watchHubStatus(bot)
  expect(bot.setPresence).toHaveBeenCalledExactlyOnceWith({ activities })
  bot.setPresence.mockClear()
  bot.discord.emit(Events.ShardResume, 0, 0)
  expect(bot.setPresence).not.toHaveBeenCalled()
  bot.discord.emit(Events.ShardReady, 0, undefined)
  expect(bot.setPresence).toHaveBeenCalledExactlyOnceWith({ shardId: 0, activities })
  stop()
})

test('READY reads the latest count even if a normal update is pending', () => {
  vi.useFakeTimers()
  const bot = statusClient()
  const stop = watchHubStatus(bot)
  bot.store.setState({ threads: { a: busyView('a') } })
  bot.discord.emit(Events.ShardReady, 0, undefined)
  const states = () => bot.setPresence.mock.calls.map(([p]) => p.activities?.[0]?.state)
  expect(states()).toEqual(['Idle', 'Working in 1 thread'])
  vi.advanceTimersByTime(2_000)
  expect(states()).toEqual(['Idle', 'Working in 1 thread'])
  bot.store.setState({ threads: {} })
  stop()
  bot.discord.emit(Events.ShardReady, 0, undefined)
  vi.advanceTimersByTime(2_000)
  expect(states()).toEqual(['Idle', 'Working in 1 thread'])
})

test('the Discord client publishes no hub activity', () => {
  vi.useFakeTimers()
  const bot = statusClient(null)
  const stop = watchHubStatus(bot)
  bot.discord.emit(Events.ShardReady, 0, undefined)
  bot.store.setState({ threads: { a: busyView('a') } })
  vi.advanceTimersByTime(2_000)
  expect(bot.setPresence).not.toHaveBeenCalled()
  stop()
})
