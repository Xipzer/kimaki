// Fork: a message Kimaki cannot deliver is answered in the thread instead of only logged.
import fs from 'node:fs'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { eq } from 'drizzle-orm'
import { openDb } from './db.ts'
import { thread_sessions } from './schema.ts'
import { TEST_USER_ID, waitForFooter, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer(), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a message in a thread of this bot that has no session gets a reply, not silence', async () => {
  const channel = twin.discord.channel(twin.channelId)
  await channel.user(TEST_USER_ID).sendMessage({ content: 'Start lost-binding' })
  const thread = await channel.waitForThread({ timeout: 10_000 })
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  // The binding is gone (a lost database row), the thread stays.
  await bot.stop()
  const opened = await openDb({ dataDir, migrate: false }); if (opened instanceof Error) throw opened
  await opened.db.delete(thread_sessions).where(eq(thread_sessions.thread_id, thread.id))
  opened.close()
  bot = await startTestBot({ dataDir, twin, server })
  await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: 'are you there?' })
  await waitFor({ label: 'undelivered reply', check: async () => (await twin.discord.thread(thread.id).text()).includes('not delivered') || null })
  const text = await twin.discord.thread(thread.id).text()
  expect(text.slice(text.indexOf('are you there?'))).toMatchInlineSnapshot(`
    "are you there?
    --- from: assistant (TestBot)
    -# ✗ This thread has no session any more, so the message was not delivered. Send it in the project channel to start a new one."
  `)
})
