// Fork: a hub's `delivery` beside the content queues or forks without a typed suffix.
import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitForBotMessageContaining, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const reply = (marker: string, text: string): DeterministicMatcher => ({ id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } })
const matchers = [slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 1_500 }), reply('queued-marker', 'queued ok'), reply('forked-marker', 'forked ok')]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
  // The twin speaks Discord, which has no such field: add it to the packet as a hub would.
  bot.discord.prependListener('raw', (packet: { t?: string; d?: { content?: string; delivery?: string } }) => {
    if (packet.t !== 'MESSAGE_CREATE' || !packet.d?.content) return
    const tag = packet.d.content.match(/\[(queue|fork)\]/)?.[1]
    if (tag) packet.d.delivery = tag
  })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function slowThread(content: string) {
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: `${content} slow-marker` })
  const thread = await twin.discord.channel(twin.channelId).waitForThread({ timeout: 8_000, predicate: (t) => !before.has(t.id) })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: '*using ' })
  return thread
}

test('delivery "queue" waits for the run instead of interrupting it', async () => {
  const thread = await slowThread('Busy')
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'After you queued-marker [queue]' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'position 1' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'queued ok' })
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  const text = await twin.discord.thread(thread.id).text()
  // The first run finished: it was not interrupted.
  expect(text.indexOf('slow-done')).toBeGreaterThan(-1)
  expect(text.indexOf('slow-done')).toBeLessThan(text.indexOf('queued ok'))
})

test('delivery "fork" answers in a new thread while the run goes on', async () => {
  const thread = await slowThread('Busy too')
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Aside forked-marker [fork]' })
  const fork = await twin.discord.channel(twin.channelId).waitForThread({ timeout: 10_000, predicate: (t) => !before.has(t.id) })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: fork.id, text: 'forked ok' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'slow-done' })
  expect(await twin.discord.thread(thread.id).text()).toContain('Session forked!')
})
