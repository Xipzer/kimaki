// Fork: an attachment the bot cannot fetch (TLS, a restarting hub, an expired link)
// no longer drops the message. The text still reaches the agent, which is told the
// file is missing, and the user sees which file was left out, without its signed URL.

import fs from 'node:fs'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

// Before the bot code loads: the retries of the unreachable file wait milliseconds, not seconds.
vi.hoisted(() => { process.env['KIMAKI_DOWNLOAD_RETRY_SCALE'] = '0.001' })

import type { BotHandle } from './main.ts'
import {
  TEST_USER_ID,
  freePort,
  seedProjectChannel,
  startOpencodeTestServer,
  startTestBot,
  startTwin,
  tempDataDir,
  textParts,
  waitForFooter,
  type OpencodeTestServer,
  type TestTwin,
} from './test/harness.ts'

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([
    startOpencodeTestServer({
      matchers: [{
        id: 'unreachable',
        priority: 500,
        when: { latestUserTextRegex: 'unreachable-marker[\\s\\S]*1\\. dot\\.png \\(inline\\): [^\\n]*\\n2\\. plan\\.png: could not be downloaded' },
        then: { parts: textParts('got the text, one file missing') },
      }],
    }),
    startTwin(),
  ])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a message keeps its text and readable files when one attachment cannot be downloaded', async () => {
  const closed = await freePort()
  const signed = `http://127.0.0.1:${closed}/attachments/9002/plan.png?ex=1&hm=fixture-signature`
  const dot = `data:image/png;base64,${PNG_1X1}`
  const channel = twin.discord.channel(twin.channelId)
  await channel.user(TEST_USER_ID).sendMessage({
    content: 'unreachable-marker check these',
    attachments: [
      { id: '9001', filename: 'dot.png', content_type: 'image/png', url: dot, proxy_url: dot, size: 68 },
      { id: '9002', filename: 'plan.png', content_type: 'image/png', url: signed, proxy_url: signed, size: 100 },
    ],
  })
  const thread = await channel.waitForThread({ timeout: 10_000 })
  await waitForFooter({ discord: twin.discord, threadId: thread.id })
  const text = await twin.discord.thread(thread.id).text()
  const notice = await twin.discord.channel(twin.channelId).text()
  expect(`${text}\n${notice}`).not.toContain('fixture-signature')
  expect(text).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    unreachable-marker check these
    [attachment: dot.png]
    [attachment: plan.png]
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    got the text, one file missing
    -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
  `)
  expect(notice.split('\n').filter((line) => line.includes('Could not download'))).toMatchInlineSnapshot(`
    [
      "-# ✗ Could not download plan.png. Sent your message without it; attach it again if needed.",
    ]
  `)
})
