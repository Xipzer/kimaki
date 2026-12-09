// Fork (discord-copy.ts): with the hub's Discord copy off, a hub session gets no Discord thread and a message
// typed on Discord there is answered with one line; turned back on, the session is copied from then on.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { applyCopySettings, copyAllowed, knownCopies, resolveCopy, sendCopies } from './discord-copy.ts'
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

test('item 32: the Discord copy of a hub thread is told to the hub at once, and every known pair again after a hello', async () => {
  await applyCopySettings(discord, { hub: true, channels: {} })
  // A stand-in for the hub-side bot's lock port (copy.pairs) and for the hub's route.
  const told: unknown[] = []
  const hubCalls: Array<{ copies: Array<{ copy: string; thread: string }> }> = []
  let refuse: string | null = null
  const stand = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
      const answer = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      if (req.url === '/kimaki/copy.pairs') return void (told.push(body), answer(200, { data: { added: 0 } }))
      if (req.url !== '/hub/mirror/thread-copies' || req.method !== 'PUT') return void answer(404, { message: 'Not found' })
      hubCalls.push(body)
      const bad = body.copies.find((p: { copy: string }) => p.copy === refuse)
      if (bad) return void answer(409, { message: `Thread ${bad.copy} is in another channel than ${bad.thread}` })
      answer(200, { copies: body.copies.length, added: body.copies.length })
    })
  })
  await new Promise<void>((settle) => stand.listen(0, '127.0.0.1', settle))
  const port = (stand.address() as { port: number }).port
  const peer = tempDataDir()
  fs.mkdirSync(peer, { recursive: true })
  fs.writeFileSync(path.join(peer, 'lock-token'), 'peer-token')
  fs.writeFileSync(path.join(peer, 'lock-port'), String(port))
  const peers = discord.peerDataDirs as string[]
  peers.push(peer)
  try {
    const started = await send(hub, { channelId: twin.quietChannelId, prompt: 'copy-marker pairs' })
    if (started instanceof Error) throw started
    const copy = await waitFor({ label: 'adopted', timeout: 15_000, check: async () => discord.store.getState().sessionThreads[started.sessionId!] ?? null })
    expect(copy).not.toBe(started.threadId)
    await waitFor({ label: 'told at once', check: async () => (told.length ? true : null) })
    expect(told).toEqual([{ copies: [{ copy, thread: started.threadId }] }])
    expect(await knownCopies(discord)).toContainEqual({ copy, thread: started.threadId })

    // The hub bot's send: one call; a refused pair is left out, not the rest.
    const onHub = { hubGateway: `http://127.0.0.1:${port}`, token: 't' }
    expect(await sendCopies(onHub, [{ copy, thread: started.threadId }, { copy: '42', thread: '43' }])).toBe(2)
    refuse = '42'
    expect(await sendCopies(onHub, [{ copy, thread: started.threadId }, { copy: '42', thread: '43' }])).toBe(1)
    expect(hubCalls.map((call) => call.copies.length)).toEqual([2, 2, 1, 1])
    // A hub from before the route: nothing more is tried.
    expect(await sendCopies({ hubGateway: `http://127.0.0.1:${port}/old`, token: 't' }, [{ copy, thread: started.threadId }])).toBe(0)
  } finally {
    peers.splice(peers.indexOf(peer), 1)
    await new Promise((settle) => stand.close(settle))
    fs.rmSync(peer, { recursive: true, force: true })
  }
})
