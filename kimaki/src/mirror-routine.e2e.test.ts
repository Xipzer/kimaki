// One original turn on isolated peers. Capture the actual source enqueue and
// control only what the inbox read returns at the peer's adoption boundary.
import fs from 'node:fs'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { adoptPeerSession } from './mirror.ts'
import type { BotHandle } from './main.ts'
import { sessionEventsFile } from './session-events.ts'
import type { ThreadEvent } from './thread-reducer.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForBotMessageContaining, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let data: string, peer: string, oc: OpencodeTestServer, source: TestTwin, hub: TestTwin, sender: BotHandle, reader: BotHandle | undefined
const echo = '-# » **routine #7:** Check the orchard.\n-# **Pre-run command output**\n-# Four crates ready.'
beforeEach(async () => {
  data = tempDataDir(); peer = tempDataDir(); reader = undefined
  ;[oc, source, hub] = await Promise.all([startOpencodeTestServer({ matchers: [slowTextMatcher({ marker: 'orchard-marker', text: 'Done.', delayMs: 300 })] }), startTwin({ gateway: false }), startTwin({ gateway: true })])
  const origin = new URL(hub.discord.restUrl).origin, originalFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin === origin && url.pathname.startsWith('/hub/mirror/')) return Promise.resolve(new Response(null, { status: 204 }))
    return originalFetch(input, init)
  })
  for (const [dataDir, twin] of [[data, source], [peer, hub]] as const) await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: oc.projectDirectory })
  await warmUp({ server: oc })
  sender = await startTestBot({ dataDir: data, twin: source, server: oc, mirror: { home: 'Discord', peerDataDirs: [peer] } })
}, 60_000)

afterEach(async () => {
  await Promise.all([sender?.stop(), reader?.stop()]); await Promise.all([source?.stop(), hub?.stop(), oc?.stop()])
  vi.restoreAllMocks()
  for (const dir of [data, peer]) fs.rmSync(dir, { recursive: true, force: true })
})

test.each(['empty', 'pending', 'snapshot only'] as const)('an imported routine appears once with an inbox that is %s on first read', async mode => {
  const project = source.discord.channel(source.channelId)
  await project.user(TEST_USER_ID).sendMessage({ content: 'Start the fixture.' })
  const thread = await project.waitForThread({ timeout: 10_000 })
  await waitForFooter({ discord: source.discord, threadId: thread.id })
  const sessionID = sender.store.getState().roots[thread.id]!, client = await oc.client()
  const item = await client.session.prompt({ sessionID, delivery: 'steer', text: 'orchard-marker model-only instruction', metadata: { discord: { threadId: thread.id, home: 'Discord', echo } } })
  const active = await waitFor({ label: 'source execution active', check: async () => { const list = await client.session.active(); return list[sessionID] ? list : null } })
  await waitForFooter({ discord: source.discord, threadId: thread.id, count: 2 })
  const turns = async () => (await client.message.list({ sessionID, order: 'asc' })).data.filter(m => m.type === 'user' || m.type === 'assistant').map(m => [m.type, m.id])
  const before = await turns()
  expect(before.map(([kind]) => kind)).toEqual(['user', 'assistant', 'user', 'assistant'])
  const events: ThreadEvent[] = fs.readFileSync(sessionEventsFile({ dataDir: data, threadId: thread.id }), 'utf8').trim().split('\n').map(line => JSON.parse(line).event)
  const enqueued = events.find(e => e.type === 'session.inbox.enqueued' && e.data.inboxID === item.id)
  const delivered = events.find(e => e.type === 'session.inbox.delivered' && e.data.inboxID === item.id)
  if (enqueued?.type !== 'session.inbox.enqueued' || delivered?.type !== 'session.inbox.delivered') throw new Error('Missing source events')
  await hub.discord.prisma.channel.create({ data: { id: thread.id, guildId: hub.discord.guildId, parentId: hub.channelId, type: 11, name: 'Imported orchard' } })
  reader = await startTestBot({ dataDir: peer, twin: hub, server: oc, mirror: { home: 'Vocorum', peerDataDirs: [data] } })
  const readClient = reader.opencode.endpoint!.client
  vi.spyOn(readClient.session, 'active').mockResolvedValue(active)
  const inbox = vi.spyOn(readClient.session.inbox, 'list').mockResolvedValue(mode === 'empty' ? [] : [item])
  await adoptPeerSession(reader, { sessionId: sessionID, held: mode === 'snapshot only' ? [] : [enqueued, enqueued] })
  await waitForBotMessageContaining({ discord: hub.discord, threadId: thread.id, text: 'Four crates ready.' })
  expect(inbox).toHaveBeenCalled()
  // A real reconnect snapshot is not the first adoption. Delivery, even if
  // repeated, cannot run the routine or send its text a second time.
  reader.eventLoop.onDisconnect()
  await reader.eventLoop.onConnect({ client: readClient, reconnect: true, signal: AbortSignal.timeout(5000) })
  reader.eventLoop.onEvent(delivered); reader.eventLoop.onEvent(delivered)
  inbox.mockResolvedValue([])
  await reader.eventLoop.syncThread(thread.id)
  reader.eventLoop.dispatch(thread.id, { type: 'kimaki.replay', messages: [], note: 'Fixture drained.' })
  await waitForBotMessageContaining({ discord: hub.discord, threadId: thread.id, text: 'Fixture drained.' })
  const text = await hub.discord.thread(thread.id).text()
  expect(text.match(/Four crates ready\./g)).toHaveLength(1); expect(text).not.toContain('model-only instruction')
  expect((await source.discord.thread(thread.id).text()).match(/Four crates ready\./g)).toHaveLength(1)
  expect(await turns()).toEqual(before)
}, 60_000)
