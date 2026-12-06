// Fork (discord-copy.ts): with the hub's Discord copy off, a hub session gets no Discord thread and a message
// typed on Discord there is answered with one line; turned back on, the session is copied from then on.
import fs from 'node:fs'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { applyCopySettings, copyAllowed, resolveCopy } from './discord-copy.ts'
import type { BotHandle } from './main.ts'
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
    { id: 'hello', priority: 100, when: { latestUserTextIncludes: 'copy-marker' }, then: { parts: textParts('Hub only reply.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir: dataDiscord, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await seedProjectChannel({ dataDir: dataHub, channelId: twin.quietChannelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  ;[discord, hub] = await Promise.all([
    startTestBot({ dataDir: dataDiscord, twin, server, mirror: { home: 'Discord', peerDataDirs: [dataHub] } }),
    startTestBot({ dataDir: dataHub, twin, server, mirror: { home: 'Vocorum', peerDataDirs: [dataDiscord] } }),
  ])
}, 60_000)

afterAll(async () => {
  await Promise.all([discord?.stop(), hub?.stop()])
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDiscord, { recursive: true, force: true })
  fs.rmSync(dataHub, { recursive: true, force: true })
})

test('a thread follows its channel, a channel follows the hub', () => {
  const settings = { hub: false, channels: { c1: true, t2: false } }
  expect(resolveCopy(settings, { thread: 't1', channel: 'c1' })).toBe(true)
  expect(resolveCopy(settings, { thread: 't2', channel: 'c1' })).toBe(false)
  expect(resolveCopy(settings, { thread: 't3', channel: 'c9' })).toBe(false)
  expect(resolveCopy(null, { thread: 't3', channel: 'c9' })).toBe(true)
})

test('the last settings are kept on disk: a restart while the hub is down keeps the copy off', async () => {
  await applyCopySettings(discord, { hub: false, channels: {} })
  expect(JSON.parse(fs.readFileSync(`${dataDiscord}/discord-copy.json`, 'utf8'))).toEqual({ hub: false, channels: {} })
  const { parseCopySettings } = await import('./discord-copy.ts')
  expect(parseCopySettings(JSON.parse(fs.readFileSync(`${dataDiscord}/discord-copy.json`, 'utf8')))).toEqual({ hub: false, channels: {} })
})

test('copy off: the hub session runs with no Discord thread and Discord messages there get one line; on again: copied', async () => {
  await applyCopySettings(discord, { hub: true, channels: { [twin.quietChannelId]: false, [twin.channelId]: false } })
  const started = await send(hub, { channelId: twin.quietChannelId, prompt: 'copy-marker one' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  const sessionId = started.sessionId!
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(discord.store.getState().sessionThreads[sessionId]).toBeUndefined()

  // Typed on Discord in a channel whose copy is off: one line, no session.
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'copy-marker from discord' })
  await waitFor({ label: 'notice', check: async () => ((await twin.discord.channel(twin.channelId).text()).includes('continues in Vocorum only') ? true : null) })
  expect(copyAllowed(discord, twin.channelId)).toBe(false)

  // Turned on: the next event of the hub session adopts it on Discord.
  await applyCopySettings(discord, { hub: true, channels: {} })
  const again = await send(hub, { threadId: started.threadId, prompt: 'copy-marker two' })
  if (again instanceof Error) throw again
  const discordThread = await waitFor({ label: 'adopted', timeout: 15_000, check: async () => discord.store.getState().sessionThreads[sessionId] ?? null })
  expect(discordThread).not.toBe(started.threadId)
  await waitFor({ label: 'copied reply', timeout: 15_000, check: async () => ((await twin.discord.thread(discordThread).text()).includes('Hub only reply.') ? true : null) })

  await waitFor({ label: 'adoption notice', check: async () => ((await twin.discord.thread(discordThread).text()).includes('Mirrored session') ? true : null) })
  // Off again for this one thread: the Discord copy stops; the hub thread goes on.
  await applyCopySettings(discord, { hub: true, channels: { [started.threadId]: false } })
  const before = (await twin.discord.thread(discordThread).getMessages()).length
  const third = await send(hub, { threadId: started.threadId, prompt: 'copy-marker three' })
  if (third instanceof Error) throw third
  await waitForFooter({ discord: twin.discord, threadId: started.threadId, count: 3 })
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  expect((await twin.discord.thread(discordThread).getMessages()).length).toBe(before)
})
