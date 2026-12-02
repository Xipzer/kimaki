// Fork: OpenCode events that arrive while Discord is still connecting are kept, not dropped.
// Between login and the gateway's READY no guild is cached, and discord.js answers a thread
// fetch with null; that used to read as "no project channel" and the held events were lost.
import fs from 'node:fs'
import { Client } from 'discord.js'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [slowTextMatcher({ marker: 'late-marker', text: 'answer during startup', delayMs: 1_200 })] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  vi.restoreAllMocks()
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a reply that streams while the gateway is still connecting is posted once Discord is ready', async () => {
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Start here' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 10_000 })).id
  await waitForFooter({ discord: twin.discord, threadId: thread })
  const sessionID = bot.store.getState().roots[thread]!
  await bot.stop()
  // The gateway takes 2.5 s to connect: the REST token is set at once, READY comes late.
  const login = Client.prototype.login
  vi.spyOn(Client.prototype, 'login').mockImplementation(async function (this: Client, token?: string) {
    if (token) { this.token = token; this.rest.setToken(token) }
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    return login.call(this, token)
  })
  const client = await server.client()
  await client.session.prompt({ sessionID, text: 'late-marker please', delivery: 'steer' })
  bot = await startTestBot({ dataDir, twin, server })
  await waitFor({ label: 'the reply from the startup window', timeout: 15_000, check: async () => (await twin.discord.thread(thread).text()).includes('answer during startup') || null })
  // Posted once: the held events are folded a single time.
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  expect((await twin.discord.thread(thread).text()).match(/answer during startup/g)).toHaveLength(1)
})
