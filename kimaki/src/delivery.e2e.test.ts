// Fork: a hub's `delivery` beside the content queues or forks without a typed suffix.
import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForBotMessageContaining, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const reply = (marker: string, text: string): DeterministicMatcher => ({ id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } })
// The model answers with nothing at all: no text, no tool.
const silent: DeterministicMatcher = { id: 'silent-marker', priority: 50, when: { latestUserTextIncludes: 'silent-marker' }, then: { parts: [{ type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }] } }
// Told what it cut off: only a message that stopped a run carries the note.
const cut: DeterministicMatcher = { id: 'cut-marker', priority: 60, when: { latestUserTextRegex: 'cut-marker[\\s\\S]*<interrupted>This message stopped your previous run while it was doing: writing its answer, no tool running\\.' }, then: { parts: textParts('cut noted') } }
// Who wrote it: a person, or another agent's relay with its thread's name.
const relay: DeterministicMatcher = { id: 'relay-marker', priority: 60, when: { latestUserTextRegex: 'relay-marker[\\s\\S]*from="agent" from-thread="Relay source' }, then: { parts: textParts('relay seen as agent') } }
const typed: DeterministicMatcher = { id: 'typed-marker', priority: 60, when: { latestUserTextRegex: 'typed-marker[\\s\\S]*from="person" />' }, then: { parts: textParts('typed seen as person') } }
const mergedReply: DeterministicMatcher = { id: 'merge-marker', priority: 70, when: { latestUserTextRegex: '^3 queued messages, merged into one(?=[\\s\\S]*of 3: tommy \\(person\\) at \\d\\d:\\d\\d UTC ---\\nFirst plum-marker)(?=[\\s\\S]*fig-marker)(?=[\\s\\S]*of 3: CLI \\(agent from thread "Merge these[^\\n]*\\nAnd kiwi-marker)' }, then: { parts: textParts('all three merged ok') } }
const autoReply: DeterministicMatcher = { id: 'auto-marker', priority: 70, when: { latestUserTextRegex: '^2 queued messages, merged into one(?=[\\s\\S]*lime-marker)(?=[\\s\\S]*pear-marker)' }, then: { parts: textParts('auto merged ok') } }
const matchers = [mergedReply, autoReply, reply('plum-marker', 'plum alone'), reply('fig-marker', 'fig alone'), reply('kiwi-marker', 'kiwi alone'), reply('lime-marker', 'lime alone'), reply('pear-marker', 'pear alone'), relay, typed, reply('waited-marker', 'waited ok'), reply('urgent-marker', 'urgent ok'), reply('relay-marker', 'relay unlabelled'), reply('typed-marker', 'typed unlabelled'), slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 1_500 }), reply('queued-marker', 'queued ok'), reply('forked-marker', 'forked ok'), silent, cut, reply('cut-marker', 'cut without a note')]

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

test('fork: a turn that ends with nothing shown says so once', async () => {
  const thread = await slowThread('Quiet')
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Anything? silent-marker' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'without a reply' })
  const said = (await twin.discord.thread(thread.id).getMessages()).filter((message) => message.content?.includes('The agent ended this turn without a reply.'))
  expect(said).toHaveLength(1)
})

test('fork: a message that stops a run tells the model what it cut off', async () => {
  const thread = await slowThread('Long job')
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Stop that cut-marker' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'cut noted' })
  // Sent to an idle session it carries no such note.
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'Again cut-marker' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'cut without a note' })
})

test('fork: the model is told whether a person typed a message or another agent relayed it', async () => {
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Relay source typed-marker' })
  const source = await twin.discord.channel(twin.channelId).waitForThread({ timeout: 8_000, predicate: (t) => !before.has(t.id) })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: source.id, text: 'typed seen as person' })
  await waitForFooter({ discord: twin.discord, threadId: source.id })
  const target = await slowThread('Relay target')
  await waitForFooter({ discord: twin.discord, threadId: target.id })
  const sent = await send(bot, { threadId: target.id, prompt: 'Please check relay-marker', senderSessionId: bot.store.getState().roots[source.id]! })
  if (sent instanceof Error) throw sent
  await waitForBotMessageContaining({ discord: twin.discord, threadId: target.id, text: 'relay seen as agent' })
})

test('fork: another agent\'s message waits for a busy thread\'s run; with interrupt it stops the run', async () => {
  const source = Object.entries(bot.store.getState().roots).find(([, session]) => session)![1]
  const target = await slowThread('Busy for relays')
  const waited = await send(bot, { threadId: target.id, prompt: 'Then this waited-marker', senderSessionId: source })
  if (waited instanceof Error) throw waited
  // The run is not stopped: its own answer comes first, then the relay's.
  await waitForBotMessageContaining({ discord: twin.discord, threadId: target.id, text: 'slow-done' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: target.id, text: 'waited ok' })
  const text = await twin.discord.thread(target.id).text()
  expect(text.indexOf('slow-done')).toBeLessThan(text.indexOf('waited ok'))

  const second = await slowThread('Busy, then stopped')
  const urgent = await send(bot, { threadId: second.id, prompt: 'Stop now urgent-marker', senderSessionId: source, interrupt: true })
  if (urgent instanceof Error) throw urgent
  await waitForBotMessageContaining({ discord: twin.discord, threadId: second.id, text: 'urgent ok' })
  expect(await twin.discord.thread(second.id).text()).not.toContain('slow-done')
})

test('fork: queued messages are merged into one prompt only when asked, or by the thread\'s auto setting', async () => {
  const thread = await slowThread('Merge these')
  // A relay from a session of this bot (here the thread's own: any session makes it an agent's message).
  const source = bot.store.getState().roots[thread.id]!
  const user = twin.discord.thread(thread.id).user(TEST_USER_ID)
  await user.sendMessage({ content: 'First plum-marker [queue]' })
  await user.sendMessage({ content: 'Then fig-marker [queue]' })
  const relayed = await send(bot, { threadId: thread.id, prompt: 'And kiwi-marker', senderSessionId: source })
  if (relayed instanceof Error) throw relayed
  await waitFor({ label: 'three queued', check: async () => ((bot.store.getState().threads[thread.id]?.inbox.filter((i) => i.delivery === 'queue').length ?? 0) === 3 ? true : null) })
  expect(await bot.features.queueMerge.merge(bot, thread.id)).toMatchObject({ merged: 3 })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'all three merged ok' })
  const text = await twin.discord.thread(thread.id).text()
  expect(text).not.toMatch(/plum alone|fig alone|kiwi alone/)
  expect(text).toContain('Merged into one queued message')

  // Auto: on in this thread, two waiting messages fold by themselves.
  await waitForFooter({ discord: twin.discord, threadId: thread.id, count: 2 })
  bot.features.queueMerge.setAuto(bot, thread.id, true)
  await user.sendMessage({ content: 'Again slow-marker' })
  await waitFor({ label: 'busy again', check: async () => (bot.store.getState().threads[thread.id]?.turn ? true : null) })
  await user.sendMessage({ content: 'Now lime-marker [queue]' })
  await user.sendMessage({ content: 'Also pear-marker [queue]' })
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread.id, text: 'auto merged ok' })
  expect(await twin.discord.thread(thread.id).text()).not.toMatch(/lime alone|pear alone/)
  bot.features.queueMerge.setAuto(bot, thread.id, false)
})
