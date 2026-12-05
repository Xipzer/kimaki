// Fork (mirror.ts): two Kimaki bots on one OpenCode service serve the same sessions,
// like Discord and a Vocorum hub on one machine. Here both are in one twin guild,
// each with its own project channel for the same directory.
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

// Before the bot code loads: how long an upload waits for one chat once the other has the files.
vi.hoisted(() => { process.env['KIMAKI_UPLOAD_PATIENCE_MS'] = '400' })

import type { BotHandle } from './main.ts'
import { runLockRoute } from './lock-routes.ts'
import { send } from './prompt.ts'
import { TEST_USER_ID, slowTextMatcher, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDiscord = tempDataDir()
const dataHub = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let discord: BotHandle
let hub: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 1_500 })] }), startTwin()])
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

const threadOf = (bot: BotHandle, sessionId: string) => bot.store.getState().sessionThreads[sessionId]

test('a session started on one side is mirrored on the other; a prompt from either side reaches it and shows on both', async () => {
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Hello from Discord' })
  const discordThread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 8_000 })).id
  await waitForFooter({ discord: twin.discord, threadId: discordThread })
  const sessionId = discord.store.getState().roots[discordThread]!
  const hubThread = await waitFor({ label: 'hub thread', timeout: 10_000, check: async () => threadOf(hub, sessionId) })
  expect(hubThread).not.toBe(discordThread)
  await waitForFooter({ discord: twin.discord, threadId: hubThread })

  // Typed on the hub side: the same session answers; Discord shows who typed it, and where.
  await twin.discord.thread(hubThread).user(TEST_USER_ID).sendMessage({ content: 'And hello from Vocorum' })
  await waitForFooter({ discord: twin.discord, threadId: discordThread, count: 2 })
  await waitForFooter({ discord: twin.discord, threadId: hubThread, count: 2 })
  const scrub = (text: string) => text.replaceAll(/\d+(\.\d+)?s\b/g, 'Ns')
  expect(scrub(await twin.discord.thread(discordThread).text())).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    Hello from Discord
    --- from: assistant (TestBot)
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    -# » **tommy (Vocorum):** And hello from Vocorum
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  expect(scrub(await twin.discord.thread(hubThread).text())).toMatchInlineSnapshot(`
    "--- from: assistant (TestBot)
    -# » **tommy (Discord):** Hello from Discord
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    --- from: user (tommy)
    And hello from Vocorum
    --- from: assistant (TestBot)
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  // The side that started the session keeps it: the agent's `kimaki` calls go there.
  const info = await (await server.client()).session.get({ sessionID: sessionId })
  expect((info.metadata?.['kimaki'] as { dataDir?: string }).dataDir).toBe(dataDiscord)
}, 120_000)

test('fork: a new session title is taken by the thread of each chat, whichever side set it', async () => {
  const [discordThread, sessionId] = Object.entries(discord.store.getState().roots).find(([, session]) => threadOf(hub, session))!
  const hubThread = threadOf(hub, sessionId)!
  const names = () => Promise.all([discordThread, hubThread].map(async (id) => (await twin.discord.thread(id).getChannel())?.name))
  // As `kimaki session title` does on the bot it is run against: the session, and that bot's own thread.
  await (await server.client()).session.update({ sessionID: sessionId, title: 'Shop   Backend Manager' })
  await waitFor({ label: 'both threads renamed', timeout: 15_000, check: async () => ((await names()).every((name) => name === 'Shop Backend Manager') ? true : null) })
  // The same title again changes nothing and loops nowhere.
  await (await server.client()).session.update({ sessionID: sessionId, title: 'Shop Backend Manager' })
  await (await server.client()).session.update({ sessionID: sessionId, title: 'Shop Frontend Manager' })
  await waitFor({ label: 'both threads renamed again', timeout: 15_000, check: async () => ((await names()).every((name) => name === 'Shop Frontend Manager') ? true : null) })
})

test('fork: an upload goes to both chats at once; a slow chat does not hold the command, and an abandoned upload is never posted late', async () => {
  const [discordThread, sessionId] = Object.entries(discord.store.getState().roots).find(([, session]) => threadOf(hub, session))!
  const hubThread = threadOf(hub, sessionId)!
  const file = (name: string) => { const target = path.join(dataDiscord, name); fs.writeFileSync(target, `contents of ${name}`); return { path: target, name } }
  const copies = async (threadId: string, name: string) => (await twin.discord.thread(threadId).getMessages()).filter((message) => JSON.stringify(message).includes(name)).length
  const call = (name: string, signal = new AbortController().signal) => runLockRoute(discord, { route: 'upload', input: { id: sessionId, files: [file(name)] }, signal })

  // Both services answer: the command gets this chat's URLs, and each chat shows the file once.
  const both = await call('both-chats.txt')
  expect(both).toMatchObject({ data: { uploaded: [{ name: 'both-chats.txt' }] } })
  expect(both).not.toHaveProperty('data.note')
  await waitFor({ label: 'the file on the other chat', check: async () => ((await copies(hubThread, 'both-chats.txt')) === 1 ? true : null) })
  expect(await copies(discordThread, 'both-chats.txt')).toBe(1)

  // This chat's service does not answer: its uploads wait in the thread's queue.
  const realRun = discord.effects.run
  const held: Array<() => void> = []
  discord.effects.run = (threadId, effects) => (effects.some((effect) => effect.type === 'attachments') ? void held.push(() => realRun(threadId, effects)) : realRun(threadId, effects))
  try {
    const started = Date.now()
    const answered = await call('slow-chat.txt')
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(answered).toMatchObject({ data: { uploaded: [{ name: 'slow-chat.txt', url: null }], note: expect.stringContaining('Do not upload them again') } })
    expect(await copies(hubThread, 'slow-chat.txt')).toBe(1)
    expect(await copies(discordThread, 'slow-chat.txt')).toBe(0)

    // The command gives up (killed, or its time ran out) while its upload still waits here.
    const command = new AbortController()
    const abandoned = call('abandoned.txt', command.signal)
    await waitFor({ label: 'the upload queued', check: async () => (held.length === 2 ? true : null) })
    command.abort()
    await abandoned
  } finally {
    discord.effects.run = realRun
  }
  // The service answers again: the first file arrives here once; the abandoned one is not posted late.
  held.splice(0).forEach((release) => release())
  await waitFor({ label: 'the held file on this chat', check: async () => ((await copies(discordThread, 'slow-chat.txt')) === 1 ? true : null) })
  await sleep(500)
  expect(await copies(discordThread, 'abandoned.txt')).toBe(0)
  expect(await copies(hubThread, 'slow-chat.txt')).toBe(1)
  expect(await copies(hubThread, 'abandoned.txt')).toBe(1)
})

test('prompts queued on Discord while the session is busy (typed and from the CLI) show in the hub', async () => {
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Start the queue case' })
  const discordThread = await waitFor({
    label: 'second Discord thread',
    timeout: 10_000,
    check: async () => Object.keys(discord.store.getState().roots).find((id) => id !== Object.keys(discord.store.getState().roots)[0]),
  })
  await waitForFooter({ discord: twin.discord, threadId: discordThread })
  const sessionId = discord.store.getState().roots[discordThread]!
  const hubThread = await waitFor({ label: 'hub thread', timeout: 10_000, check: async () => threadOf(hub, sessionId) })
  await twin.discord.thread(discordThread).user(TEST_USER_ID).sendMessage({ content: 'slow-marker please' })
  await waitFor({ label: 'busy', timeout: 10_000, check: async () => (await twin.discord.thread(hubThread).text()).includes('slow-marker please') })
  await twin.discord.thread(discordThread).user(TEST_USER_ID).sendMessage({ content: 'Then this one. queue' })
  const queued = await send(discord, { threadId: discordThread, prompt: 'And one from the CLI. queue' })
  if (queued instanceof Error) throw queued
  const hubText = await waitFor({
    label: 'queued prompts in the hub',
    timeout: 10_000,
    check: async () => {
      const text = await twin.discord.thread(hubThread).text()
      return text.includes('Then this one') && text.includes('And one from the CLI') && (text.match(/deterministic-v2\*/g) ?? []).length >= 4 ? text : null
    },
  })
  expect(hubText).toContain('» **tommy (Discord):** Then this one')
}, 120_000)

test('editing or deleting a prompt on one chat edits or deletes its echo on the other', async () => {
  const sessionThreads = Object.keys(discord.store.getState().roots)
  const discordThread = sessionThreads[0]!
  const hubThread = threadOf(hub, discord.store.getState().roots[discordThread]!)!
  const user = twin.discord.thread(hubThread).user(TEST_USER_ID)
  const footers = (await twin.discord.thread(discordThread).text()).match(/deterministic-v2\*/g)?.length ?? 0
  const sent = await user.sendMessage({ content: 'Typed in Vocorum, edit me' })
  await waitForFooter({ discord: twin.discord, threadId: discordThread, count: footers + 1 })
  await user.editMessage({ messageId: sent.id, content: 'Typed in Vocorum, edited' })
  await waitFor({ label: 'edited echo', timeout: 10_000, check: async () => (await twin.discord.thread(discordThread).text()).includes('» **tommy (Vocorum):** Typed in Vocorum, edited') })
  await user.deleteMessage({ messageId: sent.id })
  await waitFor({ label: 'deleted echo', timeout: 10_000, check: async () => !(await twin.discord.thread(discordThread).text()).includes('Typed in Vocorum') })
}, 120_000)
