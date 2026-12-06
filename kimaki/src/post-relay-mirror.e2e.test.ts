// Fork (idea 25): a post shows on both chats (Discord and hub bots on one machine); the first click on either copy
// closes both, and a later click answers "already chosen".
import fs from 'node:fs'
import { ComponentType, type APIMessage } from 'discord.js'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { post, setRelay } from './post-relay.ts'
import { send } from './prompt.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDiscord = tempDataDir()
const dataHub = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let discord: BotHandle
let hub: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [
    { id: 'ready', priority: 100, when: { latestUserTextIncludes: 'ready-marker' }, then: { parts: textParts('Ready.') } },
    { id: 'click', priority: 200, when: { latestUserTextIncludes: 'User clicked:' }, then: { parts: textParts('Choice noted.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir: dataDiscord, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await seedProjectChannel({ dataDir: dataHub, channelId: twin.quietChannelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  ;[discord, hub] = await Promise.all([
    startTestBot({ dataDir: dataDiscord, twin, server, mirror: { home: 'Discord', peerDataDirs: [dataHub] } }),
    startTestBot({ dataDir: dataHub, twin, server, mirror: { home: 'Vocorum', peerDataDirs: [dataDiscord] } }),
  ])
  setRelay(dataDiscord, true)
}, 60_000)

afterAll(async () => {
  await Promise.all([discord?.stop(), hub?.stop()])
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDiscord, { recursive: true, force: true })
  fs.rmSync(dataHub, { recursive: true, force: true })
})

async function start(prompt: string) {
  const result = await send(discord, { channelId: twin.channelId, prompt })
  if (result instanceof Error) throw result
  await waitForFooter({ discord: twin.discord, threadId: result.threadId })
  const sessionId = result.sessionId!
  const hubThread = await waitFor({ label: 'hub thread', timeout: 10_000, check: async () => hub.store.getState().sessionThreads[sessionId] ?? null })
  await waitForFooter({ discord: twin.discord, threadId: hubThread })
  return { sessionId, discordThread: result.threadId, hubThread }
}

const postButton = (message: APIMessage | undefined) => {
  const row = message?.components?.[0]
  const button = row?.type === ComponentType.ActionRow ? row.components[0] : undefined
  return button?.type === ComponentType.Button && 'custom_id' in button ? button.custom_id : null
}

test('one post on both chats; the first click closes both copies, a second click on the other copy sends nothing', async () => {
  const origin = await start('ready-marker origin')
  const target = await start('ready-marker target')
  const posted = await post(discord, { threadId: target.discordThread, text: 'Pick one', buttons: [{ label: 'Alpha', color: 'blue' }, { label: 'Beta', color: 'white' }], files: [], originSessionId: origin.sessionId })
  if (posted instanceof Error) throw posted
  const discordCopy = (await twin.discord.thread(target.discordThread).getMessages()).find((m) => m.id === posted.messageIds[0])!
  const hubCopy = await waitFor({ label: 'hub copy', timeout: 10_000, check: async () => (await twin.discord.thread(target.hubThread).getMessages()).find((m) => m.content.includes('Pick one')) ?? null })
  expect(hubCopy.content).toBe(`-# post from <#${origin.hubThread}> · replies and clicks go there\nPick one`)
  const hubButton = postButton(hubCopy)!
  const discordButton = postButton(discordCopy)!

  // Clicked on the hub copy first.
  await twin.discord.thread(target.hubThread).user(TEST_USER_ID).clickButton({ messageId: hubCopy.id, customId: hubButton })
  await waitForFooter({ discord: twin.discord, threadId: origin.discordThread, count: 2 })
  for (const threadId of [target.discordThread, target.hubThread]) {
    await waitFor({ label: `closed in ${threadId}`, check: async () => {
      const copy = (await twin.discord.thread(threadId).getMessages()).find((m) => m.content.includes('Pick one'))
      return copy && (copy.components ?? []).length === 0 && copy.content.includes('chose **Alpha**') ? true : null
    } })
  }
  // A stale click on the Discord copy (its buttons were still on screen) is refused, nothing reaches the origin.
  await twin.discord.thread(target.discordThread).user(TEST_USER_ID).clickButton({ messageId: discordCopy.id, customId: discordButton.replace(/:\d+$/, ':1') }).catch(() => undefined)
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  const originText = await twin.discord.thread(origin.discordThread).text()
  expect(originText.match(/Choice noted\./g)?.length).toBe(1)
  expect(originText).not.toContain('User clicked: Beta')
})
