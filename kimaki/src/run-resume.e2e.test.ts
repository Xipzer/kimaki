// Fork: a run that fails shows Resume; one press continues it with a hidden note, no chat message.
import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const matchers: DeterministicMatcher[] = [
  { id: 'resumed', priority: 200, when: { latestUserTextIncludes: 'Continue the task from where it stopped' }, then: { parts: textParts('Carried on with the orchard.') } },
  // Errors OpenCode does not retry, so the run fails at once.
  // A stream error OpenCode retries by itself after a wait.
  { id: 'hangs', priority: 100, when: { latestUserTextIncludes: 'limit-marker' }, then: { parts: [{ type: 'error', error: { message: "This request would exceed your account's rate limit" } }] } },
  { id: 'broke', priority: 100, when: { latestUserTextIncludes: 'credit-marker' }, then: { parts: [{ type: 'error', error: { message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } }] } },
  { id: 'blocked', priority: 100, when: { latestUserTextIncludes: 'blocked-marker' }, then: { parts: [{ type: 'error', error: { message: 'Request blocked by content filtering policy' } }] } },
]

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  // OpenCode's first retry waits 2 s: count that as a long wait here.
  process.env['KIMAKI_RETRY_NOW_AFTER_MS'] = '1000'
  process.env['KIMAKI_BILLING_STOP_AFTER_MS'] = '1000'
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers, models: { 'deterministic-spare': { name: 'Spare model' } } }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  delete process.env['KIMAKI_RETRY_NOW_AFTER_MS']
  delete process.env['KIMAKI_BILLING_STOP_AFTER_MS']
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a provider-blocked run explains why and offers other models, never the blocked one', async () => {
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Explain the blocked-marker' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 10_000, predicate: (t) => !before.has(t.id) })).id
  await waitFor({ label: 'blocked line', timeout: 20_000, check: async () => (await twin.discord.thread(thread).text()).includes('Pick another model') || null })
  const line = (await twin.discord.thread(thread).getMessages()).find((m) => m.content.includes('Pick another model'))!
  const select = (line.components?.[0] as any)?.components?.[0]
  expect(select.custom_id).toMatch(/^run-resume:[0-9a-z]+:blocked$/)
  expect(select.options.map((o: any) => o.value)).toContain('deterministic-provider/deterministic-spare')
  expect(select.options.map((o: any) => o.value)).not.toContain('deterministic-provider/deterministic-v2')
  await twin.discord.simulateSelectMenu({ channelId: thread, userId: TEST_USER_ID, messageId: line.id, customId: select.custom_id, values: ['deterministic-provider/deterministic-spare'], guildId: twin.discord.guildId })
  await waitFor({ label: 'resumed answer', timeout: 20_000, check: async () => (await twin.discord.thread(thread).text()).includes('Carried on with the orchard.') || null })
  await waitForFooter({ discord: twin.discord, threadId: thread })
  const text = await twin.discord.thread(thread).text()
  expect(text).toContain('Resumed on Spare model by')
  // The note reaches the model only: nothing in the chat says "continue".
  expect(text).not.toContain('Continue the task')
  expect((await twin.discord.thread(thread).getMessages()).find((m) => m.id === line.id)!.components ?? []).toEqual([])
  expect(text).toContain('deterministic-spare')
  // A press on the spent line (an older client still showing it) does nothing more.
  await twin.discord.simulateSelectMenu({ channelId: thread, userId: TEST_USER_ID, messageId: line.id, customId: select.custom_id, values: ['deterministic-provider/deterministic-spare'], guildId: twin.discord.guildId })
  await new Promise((r) => setTimeout(r, 1_000))
  expect((await twin.discord.thread(thread).text()).match(/Carried on with the orchard\./g)).toHaveLength(1)
})

test('a run waiting to retry offers Retry now; a press stops the wait and carries on, with nothing typed in the chat', async () => {
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Count to the limit-marker' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 10_000, predicate: (t) => !before.has(t.id) })).id
  const line = await waitFor({ label: 'waiting line', timeout: 20_000, check: async () => (await twin.discord.thread(thread).getMessages()).find((m) => JSON.stringify(m.components ?? []).includes(':wait')) ?? null })
  expect(line.content).toMatch(/^-# retrying <t:(\d+):R>, <t:\1:f> \(attempt 2\): This request would exceed/)
  const button = (line.components![0] as any).components.find((c: any) => c.label === 'Retry now')
  expect(button.custom_id).toMatch(/^run-resume:[0-9a-z]+:wait$/)
  await twin.discord.simulateButtonClick({ channelId: thread, userId: TEST_USER_ID, messageId: line.id, customId: button.custom_id, guildId: twin.discord.guildId })
  await waitFor({ label: 'carried on', timeout: 20_000, check: async () => (await twin.discord.thread(thread).text()).includes('Carried on with the orchard.') || null })
  await waitForFooter({ discord: twin.discord, threadId: thread })
  const text = await twin.discord.thread(thread).text()
  expect(text).toContain('Retried now by')
  expect(text).not.toContain('Continue the task')
  expect((await twin.discord.thread(thread).getMessages()).find((m) => m.id === line.id)!.components ?? []).toEqual([])
})

test('out of credit: the run ends at the first long wait with the Resume line, the session is idle, and Resume carries on', async () => {
  const before = new Set((await twin.discord.channel(twin.channelId).getThreads()).map((t) => t.id))
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Spend the credit-marker' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 10_000, predicate: (t) => !before.has(t.id) })).id
  const line = await waitFor({ label: 'credit line', timeout: 20_000, check: async () => (await twin.discord.thread(thread).getMessages()).find((m) => JSON.stringify(m.components ?? []).includes(':account')) ?? null })
  expect(line.content).toContain('Your credit balance is too low')
  expect(line.content).toContain('out of credit or at its limit')
  const sessionId = bot.store.getState().roots[thread]!
  const client = await server.client()
  // Idle within seconds, not at the next retry: nothing else waits behind this run.
  await waitFor({ label: 'idle', timeout: 10_000, check: async () => (sessionId in (await client.session.active()) ? null : true) })
  expect((await twin.discord.thread(thread).text())).not.toContain('retrying')
  const button = (line.components![0] as any).components.find((c: any) => c.label === 'Resume')
  await twin.discord.simulateButtonClick({ channelId: thread, userId: TEST_USER_ID, messageId: line.id, customId: button.custom_id, guildId: twin.discord.guildId })
  await waitFor({ label: 'carried on', timeout: 20_000, check: async () => (await twin.discord.thread(thread).text()).includes('Carried on with the orchard.') || null })
})
