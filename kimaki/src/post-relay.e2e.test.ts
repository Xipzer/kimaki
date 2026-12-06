// Fork (idea 25): a post shows in another thread with no run there; a click or a reply goes to the origin thread.
import fs from 'node:fs'
import { ComponentType } from 'discord.js'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { post, setRelay } from './post-relay.ts'
import { send } from './prompt.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDir = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [
    { id: 'origin', priority: 100, when: { latestUserTextIncludes: 'origin-marker' }, then: { parts: textParts('Origin ready.') } },
    { id: 'orchestrator', priority: 100, when: { latestUserTextIncludes: 'orchestrator-marker' }, then: { parts: textParts('Orchestrator ready.') } },
    { id: 'click', priority: 200, when: { latestUserTextIncludes: 'User clicked: Ship it' }, then: { parts: textParts('Shipping, as chosen.') } },
    { id: 'reply', priority: 200, when: { latestUserTextIncludes: 'reply to your post' }, then: { parts: textParts('Got your reply.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)
afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function start(prompt: string) {
  const result = await send(bot, { channelId: twin.channelId, prompt })
  if (result instanceof Error) throw result
  await waitForFooter({ discord: twin.discord, threadId: result.threadId })
  return result
}

test('the relay is off until switched on', async () => {
  const off = await post(bot, { threadId: '1', text: 'x', buttons: [], files: [], originThreadId: '2' })
  expect(off instanceof Error && off.message).toContain('Post relay is off')
})

test('a post wakes nobody; a click and a reply on it reach the origin thread only', async () => {
  setRelay(dataDir, true)
  const origin = await start('origin-marker')
  const orchestrator = await start('orchestrator-marker')
  const posted = await post(bot, { threadId: orchestrator.threadId, text: 'Release 1.2 is ready. Ship it?', buttons: [{ label: 'Ship it', color: 'green' }], files: [], originSessionId: origin.sessionId ?? undefined })
  if (posted instanceof Error) throw posted
  const thread = twin.discord.thread(orchestrator.threadId)
  const message = (await thread.getMessages()).find((m) => m.id === posted.messageIds[0])!
  expect(message.content).toBe(`-# post from <#${origin.threadId}> · replies and clicks go there\nRelease 1.2 is ready. Ship it?`)
  const button = message.components?.[0]?.type === ComponentType.ActionRow ? message.components[0].components[0] : undefined
  if (!button || button.type !== ComponentType.Button || !('custom_id' in button)) throw new Error('no button')

  await thread.user(TEST_USER_ID).clickButton({ messageId: message.id, customId: button.custom_id })
  await waitForFooter({ discord: twin.discord, threadId: origin.threadId, count: 2 })
  await thread.user(TEST_USER_ID).sendMessage({ content: 'Wait for the changelog first', messageReference: { message_id: message.id, channel_id: orchestrator.threadId } })
  await waitForFooter({ discord: twin.discord, threadId: origin.threadId, count: 3 })

  const originText = await twin.discord.thread(origin.threadId).text()
  expect(originText).toContain('Shipping, as chosen.')
  expect(originText).toContain('Wait for the changelog first')
  expect(originText).toContain('Got your reply.')
  // The orchestrator ran once (its own first prompt): the post, the click and the reply started no run there.
  const orchestratorText = await thread.text()
  expect(orchestratorText.match(/Orchestrator ready\./g)?.length).toBe(1)
  expect(orchestratorText).not.toContain('Shipping, as chosen.')
  expect(orchestratorText).not.toContain('Got your reply.')
  await waitFor({ label: 'chosen line', check: async () => ((await thread.getMessages()).find((m) => m.id === message.id)?.content.includes('chose **Ship it**') ? true : null) })
  expect((await thread.getMessages()).find((m) => m.id === message.id)?.components ?? []).toEqual([])
})
