// Fork (mirror.ts): two Kimaki bots on one OpenCode service serve the same sessions,
// like Discord and a Vocorum hub on one machine. Here both are in one twin guild,
// each with its own project channel for the same directory.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

// Before the bot code loads: how long an upload waits for one chat once the other has the files.
vi.hoisted(() => { process.env['KIMAKI_UPLOAD_PATIENCE_MS'] = '400' })

import type { BotHandle } from './main.ts'
import { runLockRoute } from './lock-routes.ts'
import { mirrorChannel, sweepThreadNames } from './mirror.ts'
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

test('fork: a thread renamed on Discord is passed to the other chat\'s bot, which puts it to the hub\'s mirror as on adoption', async () => {
  const [discordThread] = Object.entries(discord.store.getState().roots).find(([, session]) => threadOf(hub, session))!
  // One stand-in for both ends the test twin lacks: a peer bot's port, and the hub's mirror route.
  const calls: Array<{ url: string; auth: string; body: any }> = []
  const stand = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => { calls.push({ url: `${req.method} ${req.url}`, auth: String(req.headers.authorization), body: JSON.parse(raw) }); res.writeHead(200, { 'content-type': 'application/json' }).end('{}') })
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
    const thread = await discord.discord.channels.fetch(discordThread)
    if (!thread?.isThread()) throw new Error('no Discord thread')
    await thread.setName('Shop Graphics Orders')
    const told = await waitFor({ label: 'the rename passed to the peer', timeout: 15_000, check: async () => calls.find((call) => call.url === 'POST /kimaki/mirror.channel') ?? null })
    expect(told).toMatchObject({ auth: 'Bearer peer-token', body: { channel: { id: discordThread, guild_id: twin.discord.guildId, type: 11, name: 'Shop Graphics Orders', parent_id: twin.channelId } } })
    // With the thread's state and owner: a hub that replaces what a copy leaves out must not reopen, unlock or orphan it.
    expect(told.body.channel).toMatchObject({ owner_id: expect.stringMatching(/^\d+$/), thread_metadata: { archived: false, locked: false, auto_archive_duration: 1440, archive_timestamp: expect.stringMatching(/^\d{4}-/) } })
    expect(Object.keys(told.body.channel).sort()).toEqual(expect.arrayContaining(['flags', 'guild_id', 'id', 'name', 'owner_id', 'parent_id', 'thread_metadata', 'type']))
    // Another change of the same thread (not its name): nothing more is sent.
    await thread.setRateLimitPerUser(5)
    await sleep(1_000)
    expect(calls.filter((call) => call.url === 'POST /kimaki/mirror.channel')).toHaveLength(1)

    // The catch-up after a start: each open thread under a project channel, with the name Discord has now.
    const before = calls.length
    expect(await sweepThreadNames(discord)).toBeGreaterThanOrEqual(1)
    await waitFor({ label: 'the catch-up passed on', check: async () => calls.slice(before).find((call) => call.body.channel?.id === discordThread) ?? null })
    expect(calls.slice(before).find((call) => call.body.channel?.id === discordThread)!.body.channel).toMatchObject({ name: 'Shop Graphics Orders', type: 11, parent_id: twin.channelId, owner_id: expect.stringMatching(/^\d+$/), thread_metadata: { archived: false, locked: false } })

    // The hub-side bot's part: that channel goes to the hub's mirror, with the bot's credential.
    expect(await mirrorChannel({ hubUrl: `http://127.0.0.1:${port}`, token: 'machine:secret' }, told.body.channel)).toEqual({ mirrored: true })
    expect(calls.at(-1)).toMatchObject({ url: `PUT /hub/mirror/channels/${discordThread}?known=1`, auth: 'Bot machine:secret', body: { name: 'Shop Graphics Orders', type: 11 } })
    // A bot that is not on a hub, or a channel without an id: nothing is sent.
    expect(await mirrorChannel({ hubUrl: null, token: 'x' }, told.body.channel)).toEqual({ mirrored: false })
    expect(await mirrorChannel({ hubUrl: `http://127.0.0.1:${port}`, token: 'x' }, { id: '../admin', name: 'x' })).toEqual({ mirrored: false })
  } finally {
    peers.splice(peers.indexOf(peer), 1)
    stand.close()
    fs.rmSync(peer, { recursive: true, force: true })
  }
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

test('fork: a Workspace item reaches the hub through the bot that is on it, and Discord gets the file as one message edited in place', async () => {
  const [discordThread, sessionId] = Object.entries(discord.store.getState().roots).find(([, session]) => threadOf(hub, session))!
  const hubThread = threadOf(hub, sessionId)!
  // The test's second bot is on the twin, not on a hub. One stand-in gives it one: the hub's item
  // routes, and that bot's `workspace.copy` port, answered by its own code with a hub to publish to.
  const taken: Array<{ url: string; auth: string; kind: unknown; type: unknown; body: string }> = []
  let version = 0
  let onHub: BotHandle = hub
  const stand = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      const answer = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      if (req.url === '/kimaki/workspace.copy') {
        if (req.headers.authorization !== 'Bearer peer-token') return void answer(401, { error: 'no' })
        return void hub.features.items.copy(onHub, JSON.parse(body)).then((result) => (result instanceof Error ? answer(400, { error: result.message }) : answer(200, result)))
      }
      if (!req.url?.startsWith('/hub/workspace/')) return void answer(404, { message: 'Not found' })
      taken.push({ url: `${req.method} ${req.url}`, auth: String(req.headers.authorization), kind: req.headers['x-ws-kind'], type: req.headers['content-type'], body })
      answer(200, req.method === 'DELETE' ? {} : { v: ++version })
    })
  })
  await new Promise<void>((settle) => stand.listen(0, '127.0.0.1', settle))
  const port = (stand.address() as { port: number }).port
  onHub = { ...hub, hubGateway: `http://127.0.0.1:${port}` }
  const peer = tempDataDir()
  fs.mkdirSync(peer, { recursive: true })
  fs.writeFileSync(path.join(peer, 'lock-token'), 'peer-token')
  fs.writeFileSync(path.join(peer, 'lock-port'), String(port))
  const peers = discord.peerDataDirs as string[]
  const real = peers.splice(0, peers.length, peer)
  const shown = async (threadId: string, title: string) => (await twin.discord.thread(threadId).getMessages()).filter((message) => message.content?.startsWith(`Workspace · ${title} · `))
  const count = path.join(server.projectDirectory, 'crates.md')
  try {
    // A session Discord's bot owns: the hub's bot publishes it, and Discord's bot posts the file.
    fs.writeFileSync(count, '# Crates: 1')
    expect(await discord.features.items.change(discord, { op: 'put', id: 'crates', sessionId, file: 'crates.md', title: 'Crate count' })).toMatchObject({ id: 'crates', v: 1 })
    expect(taken).toMatchObject([{ url: `PUT /hub/workspace/${hubThread}/items/crates`, auth: expect.stringMatching(/^Bot /), kind: 'doc', type: 'text/markdown', body: '# Crates: 1' }])
    const first = await waitFor({ label: 'the file on Discord', check: async () => (await shown(discordThread, 'Crate count'))[0] ?? null })
    expect(first).toMatchObject({ content: 'Workspace · Crate count · v1', attachments: [{ filename: 'crates.md' }] })

    // The next version edits that message; the same bytes again change nothing anywhere.
    fs.writeFileSync(count, '# Crates: 2')
    expect(await discord.features.items.change(discord, { op: 'put', id: 'crates', sessionId, file: 'crates.md' })).toMatchObject({ id: 'crates', v: 2 })
    expect(await discord.features.items.change(discord, { op: 'put', id: 'crates', sessionId, file: 'crates.md' })).toMatchObject({ id: 'crates', v: 2, unchanged: true })
    expect(taken.map((call) => call.body)).toEqual(['# Crates: 1', '# Crates: 2'])
    await waitFor({ label: 'the message edited', check: async () => ((await shown(discordThread, 'Crate count'))[0]?.content.endsWith('v2') ? true : null) })
    const second = await shown(discordThread, 'Crate count')
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ id: first.id, attachments: [{ filename: 'crates.md' }] })

    // Closed: gone from the hub, and the message is deleted on Discord.
    expect(await discord.features.items.change(discord, { op: 'close', id: 'crates', sessionId })).toMatchObject({ id: 'crates', closed: true })
    expect(taken.at(-1)).toMatchObject({ url: `DELETE /hub/workspace/${hubThread}/items/crates` })
    await waitFor({ label: 'the message deleted', check: async () => ((await shown(discordThread, 'Crate count')).length === 0 ? true : null) })

    // A session the hub's bot owns: it publishes itself, and asks Discord's bot (its real port) for the copy there.
    peers.splice(0, peers.length, ...real)
    const known = new Set(Object.keys(hub.store.getState().roots))
    await twin.discord.channel(twin.quietChannelId).user(TEST_USER_ID).sendMessage({ content: 'Count the pallets' })
    const ownThread = await waitFor({ label: 'a thread of the hub side', timeout: 15_000, check: async () => Object.keys(hub.store.getState().roots).find((id) => !known.has(id)) })
    await waitForFooter({ discord: twin.discord, threadId: ownThread })
    const own = hub.store.getState().roots[ownThread]!
    const mirrored = await waitFor({ label: 'its Discord thread', timeout: 15_000, check: async () => threadOf(discord, own) })
    expect(await hub.features.items.change(onHub, { op: 'put', id: 'pallets', sessionId: own, file: 'crates.md' })).toMatchObject({ id: 'pallets', v: 3 })
    expect(taken.at(-1)).toMatchObject({ url: `PUT /hub/workspace/${ownThread}/items/pallets`, body: '# Crates: 2' })
    const copy = await waitFor({ label: 'the copy on Discord', check: async () => (await shown(mirrored, 'pallets'))[0] ?? null })
    expect(copy).toMatchObject({ content: 'Workspace · pallets · v3', attachments: [{ filename: 'pallets.md' }] })

    expect(await hub.features.items.change(onHub, { op: 'close', id: 'pallets', sessionId: own })).toMatchObject({ id: 'pallets', closed: true })
    expect(taken.at(-1)).toMatchObject({ url: `DELETE /hub/workspace/${ownThread}/items/pallets` })
    await waitFor({ label: 'the copy deleted', check: async () => ((await shown(mirrored, 'pallets')).length === 0 ? true : null) })
  } finally {
    peers.splice(0, peers.length, ...real)
    await new Promise((settle) => stand.close(settle))
    fs.rmSync(peer, { recursive: true, force: true })
  }
}, 90_000)

test('fork: a Briefing goes to the hub as briefing (an older hub: ask in the chat; no hub: posted in the chat alone), and Discord answers it with selects or the stepper', async () => {
  const answers: unknown[] = []
  let answerStatus=409
  const [discordThread, sessionId] = Object.entries(discord.store.getState().roots).find(([, session]) => threadOf(hub, session))!
  const taken: Array<{ kind: unknown; type: unknown; body: string }> = []
  let version = 0
  let old = false
  let onHub: BotHandle = hub
  const stand = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      const answer = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      if (req.url === '/kimaki/workspace.copy') return void hub.features.items.copy(onHub, JSON.parse(body)).then((result) => (result instanceof Error ? answer(400, { error: result.message }) : answer(200, result)))
      if (req.url === '/kimaki/briefing.answers') return void runLockRoute(onHub,{route:'briefing.answers',input:JSON.parse(body),signal:AbortSignal.timeout(5000)}).then(r=>r instanceof Error ? answer(400,{}) : answer(200,r))
      if (req.url?.endsWith('/items/needs-you/answers')) {
        if(answerStatus!==200) return void answer(answerStatus,{})
        answers.push(JSON.parse(body));return void answer(200,JSON.parse(body))
      }
      if (!req.url?.startsWith('/hub/workspace/')) return void answer(404, { message: 'Not found' })
      taken.push({ kind: req.headers['x-ws-kind'], type: req.headers['content-type'], body })
      if (old && req.headers['x-ws-kind'] === 'briefing') return void answer(400, { error: 'x-ws-kind must be one of html, doc, site' })
      answer(200, req.method === 'DELETE' ? {} : { v: ++version })
    })
  })
  await new Promise<void>((settle) => stand.listen(0, '127.0.0.1', settle))
  const port = (stand.address() as { port: number }).port
  onHub = { ...hub, hubGateway: `http://127.0.0.1:${port}` }
  const peer = tempDataDir()
  fs.mkdirSync(peer, { recursive: true })
  fs.writeFileSync(path.join(peer, 'lock-token'), 'peer-token')
  fs.writeFileSync(path.join(peer, 'lock-port'), String(port))
  const peers = discord.peerDataDirs as string[]
  const real = peers.splice(0, peers.length, peer)
  const file = path.join(server.projectDirectory, 'needs.json')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  fs.writeFileSync(path.join(server.projectDirectory, 'before.png'), Buffer.from(png, 'base64'))
  const brief = (q2: string) => ({ title: 'Needs you', sections: [
    { title: 'Landed', items: [{ id: 'nav', title: 'Settings nav', text: ['Matches Discord now.'], pairs: [[{ path: 'before.png', caption: 'Before' }, { path: 'before.png', caption: 'After' }]] }] },
    { title: 'Decide', items: [
      { id: 'accent', title: 'Colour picker: OK to land?', choices: [{ label: 'Looks right, land it', primary: true }, { label: 'I want changes' }] },
      { id: 'panels', title: q2, multi: ['Search results', 'Inbox'] },
    ] },
  ] })
  const shown = async () => (await twin.discord.thread(discordThread).getMessages()).filter((message) => message.content?.startsWith('Workspace · Needs you · '))
  const ids = (message: { components?: unknown[] }) => (message.components ?? []).map((r) => (r && typeof r === 'object' && 'components' in r ? (r.components as Array<{ custom_id?: string }>).map((c) => c.custom_id ?? '') : []))
  const user = twin.discord.thread(discordThread).user(TEST_USER_ID)
  const thread = twin.discord.thread(discordThread)
  try {
    fs.writeFileSync(file, JSON.stringify(brief('Which side panels do you use?')))
    expect(await discord.features.items.change(discord, { op: 'put', id: 'needs-you', sessionId, file: 'needs.json' })).toMatchObject({ id: 'needs-you', v: 1 })
    expect(taken[0]).toMatchObject({ kind: 'briefing', type: 'application/json' })
    expect(JSON.parse(taken[0]!.body).sections[0].items[0].pairs[0][0]).toEqual({ src: `data:image/png;base64,${png}`, caption: 'Before' })

    const posted = await waitFor({ label: 'the Briefing on Discord', check: async () => (await shown())[0] ?? null })
    expect(posted.content).toContain('Pick one: Looks right, land it / I want changes')
    expect(ids(posted)).toEqual([['brief:pick:needs-you:0'], ['brief:pick:needs-you:1'], ['brief:send:needs-you']])
    await user.selectMenu({ messageId: posted.id, customId: 'brief:pick:needs-you:0', values: ['c0'] })
    await user.selectMenu({ messageId: posted.id, customId: 'brief:pick:needs-you:1', values: ['m1'] })
    await user.clickButton({ messageId: posted.id, customId: 'brief:send:needs-you' })
    await waitFor({label:'conflict refused',check:async()=>(await thread.text()).includes('already being sent')})
    expect(await thread.text()).not.toContain('Answers to Needs you (2 answered)')
    answerStatus=503
    await user.clickButton({messageId:posted.id,customId:'brief:send:needs-you'})
    await waitFor({ label: 'the answers as a turn', timeout: 15_000, check: async () => ((await thread.text()).includes('Answers to Needs you (2 answered)') ? true : null) })
    expect(answers).toHaveLength(0)
    answerStatus=200
    await waitFor({label:'saved after recovery',check:async()=>answers.length===1})
    expect((await thread.text()).split('Answers to Needs you (2 answered)')).toHaveLength(2)
    expect(answers).toEqual([expect.objectContaining({v:1,briefing:'briefing',user_id:TEST_USER_ID,picks:expect.any(Object),answers:expect.any(Array),text:expect.any(String)})])
    await waitFor({label:'Discord controls closed',check:async()=>ids((await shown())[0]!).length===0})

    // An older hub refuses the kind: the agent is told to ask in the chat, and nothing changes anywhere.
    old = true
    const calls = taken.length
    fs.writeFileSync(file, JSON.stringify(brief('Which side panels do you keep open?')))
    expect(String(await discord.features.items.change(discord, { op: 'put', id: 'needs-you', sessionId, file: 'needs.json', title: 'Needs you' }))).toContain('This Vocorum hub has no Briefing yet: ask in the chat')
    expect(taken.slice(calls).map((call) => call.kind)).toEqual(['briefing'])
    expect((await shown())[0]?.content).not.toContain('keep open')

    // No hub at all (no peer on one): the same put posts the Briefing in the chat, its pictures attached.
    peers.splice(0, peers.length)
    const hubCalls = taken.length
    expect(await discord.features.items.change(discord, { op: 'put', id: 'needs-you', sessionId, file: 'needs.json' })).toMatchObject({ id: 'needs-you', v: 2 })
    expect(taken.length).toBe(hubCalls)
    const alone = await waitFor({ label: 'the Briefing in the chat alone', check: async () => ((m) => (m?.content.includes('keep open') ? m : null))((await shown())[0]) })
    expect(alone.content).toContain('2 pictures attached')
    expect(alone.attachments.map((a) => a.filename)).toEqual(['nav-1-before.png', 'nav-2-after.png'])
    expect(ids(alone)).toEqual([['brief:pick:needs-you:0'], ['brief:pick:needs-you:1'], ['brief:send:needs-you']])
    await user.selectMenu({ messageId: alone.id, customId: 'brief:pick:needs-you:0', values: ['c1'] })
    await user.clickButton({ messageId: alone.id, customId: 'brief:send:needs-you' })
    await waitFor({ label: 'its answers as a turn', timeout: 15_000, check: async () => ((await thread.text()).includes('Colour picker: OK to land?: I want changes') ? true : null) })
    peers.splice(0, peers.length, peer)

    // Five asks, one only written: one Answer here button, stepped through in a message only the person sees.
    old = false
    const many = { title: 'Needs you', sections: [{ title: 'Decide', items: [
      ...[1, 2, 3, 4].map((n) => ({ id: `q${n}`, title: `Question ${n}?`, choices: [{ label: 'Yes' }, { label: 'No' }] })),
      { id: 'why', title: 'Why?', free: true, free_hint: 'Say why' },
    ] }] }
    fs.writeFileSync(file, JSON.stringify(many))
    expect(await discord.features.items.change(discord, { op: 'put', id: 'needs-you', sessionId, file: 'needs.json', kind: 'briefing' })).toMatchObject({ id: 'needs-you' })
    const card = await waitFor({ label: 'the stepper card', check: async () => ((c) => (c && ids(c)[0]?.[0] === 'brief:step:needs-you:0' ? c : null))((await shown())[0]) })
    const opened = await user.clickButton({ messageId: card.id, customId: 'brief:step:needs-you:0' })
    await thread.waitForInteractionAck({ interactionId: opened.id, timeout: 10_000 })
    expect((JSON.parse((await thread.getInteractionResponse(opened.id))?.data ?? '{}') as { content?: string }).content).toContain('**1/5. Question 1?**')
    const eph = await waitFor({ label: 'the step message', check: async () => (await thread.getInteractionResponse(opened.id))?.messageId ?? null })
    await thread.waitForInteractionAck({ interactionId: (await user.selectMenu({ messageId: eph, customId: 'brief:choose:needs-you:0', values: ['c0'] })).id, timeout: 10_000 })
    for (const customId of ['brief:next:needs-you:0', 'brief:skip:needs-you:1']) await thread.waitForInteractionAck({ interactionId: (await user.clickButton({ messageId: eph, customId })).id, timeout: 10_000 })
    await thread.waitForInteractionAck({ interactionId: (await user.submitModal({ customId: 'brief:note:needs-you:4', messageId: eph, fields: [{ customId: 'text', value: 'Because it is late' }] })).id, timeout: 10_000 })
    await thread.waitForInteractionAck({ interactionId: (await user.clickButton({ messageId: eph, customId: 'brief:send:needs-you' })).id, timeout: 10_000 })
    await waitFor({ label: 'the stepped answers as a turn', timeout: 15_000, check: async () => ((await thread.text()).includes('Answers to Needs you (2 answered, 1 skipped, 2 left open)') ? true : null) })
    expect(await thread.text()).toContain('Why?: Because it is late')

    expect(await discord.features.items.change(discord, { op: 'close', id: 'needs-you', sessionId })).toMatchObject({ closed: true })
    await waitFor({ label: 'the message deleted', check: async () => ((await shown()).length === 0 ? true : null) })
  } finally {
    peers.splice(0, peers.length, ...real)
    await new Promise((settle) => stand.close(settle))
    fs.rmSync(peer, { recursive: true, force: true })
  }
}, 120_000)
