// Fork: no real uploads, credentials or hub. Two Kimakis share one isolated OpenCode;
// the hub boundary records the actual multipart request and exposes the stored same-ID message.
import fs from 'node:fs'
import { Resvg } from '@resvg/resvg-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { adoptPeerSession } from './mirror.ts'
import type { BotHandle } from './main.ts'
import { sessionEventsFile } from './session-events.ts'
import type { ThreadEvent } from './thread-reducer.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForBotMessageContaining, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let data: string, peer: string, oc: OpencodeTestServer, source: TestTwin, hub: TestTwin, sourceBot: BotHandle, hubBot: BotHandle | undefined
const puts: Request[] = []
const stored = new Map<string, unknown>()
// A generated 3 x 2 orange swatch. No test reads a user's upload.
const orangeJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCrARg9f//Z', 'base64')

beforeEach(async () => {
  data = tempDataDir()
  peer = tempDataDir()
  puts.length = 0
  stored.clear()
  hubBot = undefined
  ;[oc, source, hub] = await Promise.all([startOpencodeTestServer(), startTwin({ gateway: false }), startTwin({ gateway: true })])
  const origin = new URL(hub.discord.restUrl).origin
  const fetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin !== origin) return fetch(input, init)
    if (url.pathname.startsWith('/hub/mirror/')) {
      if (/^\/hub\/mirror\/messages\/\d+$/.test(url.pathname)) {
        const req = new Request(input, init)
        const form = await req.clone().formData()
        const message = JSON.parse(String(form.get('payload_json')))
        stored.set(`${message.channel_id}/${message.id}`, { ...message, attachments: message.attachments.map((a: { id: string; filename: string }) => ({ ...a, url: `${origin}/attachments/${a.id}/${a.filename}` })) })
        puts.push(req)
      }
      return new Response(null, { status: 204 })
    }
    const message = url.pathname.match(/^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)$/)
    if (message && (init?.method ?? 'GET') === 'GET') {
      const copy = stored.get(`${message[1]}/${message[2]}`)
      return copy ? Response.json(copy) : new Response(null, { status: 404 })
    }
    return fetch(input, init)
  })
  for (const [dataDir, twin] of [[data, source], [peer, hub]] as const) {
    await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: oc.projectDirectory })
  }
  await warmUp({ server: oc })
  sourceBot = await startTestBot({ dataDir: data, twin: source, server: oc, mirror: { home: 'Discord', peerDataDirs: [peer] } })
}, 60_000)

afterEach(async () => {
  await Promise.all([sourceBot?.stop(), hubBot?.stop()])
  await Promise.all([source?.stop(), hub?.stop(), oc?.stop()])
  vi.restoreAllMocks()
  for (const dir of [data, peer]) fs.rmSync(dir, { recursive: true, force: true })
})

async function uploadCase(mode: 'history first' | 'live first' | 'held first') {
  const connectPeer = () => startTestBot({ dataDir: peer, twin: hub, server: oc, mirror: { home: 'Vocorum', peerDataDirs: [data] } })
  if (mode === 'live first') hubBot = await connectPeer()
  const { filename, mime, imageId, image } = mode === 'live first'
    ? { filename: 'swatch.png', mime: 'image/png', imageId: '8002', image: new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"><rect width="3" height="2" fill="green"/></svg>').render().asPng() }
    : { filename: 'swatch.jpg', mime: 'image/jpeg', imageId: '8001', image: orangeJpeg }
  const url = `data:${mime};base64,${image.toString('base64')}`
  const chan = source.discord.channel(source.channelId)
  const seen = new Set((await chan.getThreads()).map((t) => t.id))
  const before = puts.length
  const msg = await chan.user(TEST_USER_ID).sendMessage({ content: '', attachments: [{ id: imageId, filename, content_type: mime, url, proxy_url: url, size: image.length }] })
  const thread = await chan.waitForThread({ predicate: (t) => !seen.has(t.id), timeout: 10_000 })
  await waitForFooter({ discord: source.discord, threadId: thread.id })
  const sessionId = sourceBot.store.getState().roots[thread.id]!
  if (mode !== 'live first') {
    expect(puts).toHaveLength(0)
    const held: ThreadEvent[] = []
    if (mode === 'held first') {
      // Imported thread, with an empty inbox by the time adoption finishes. Only the
      // enqueue held during adoption can produce the copy (no new turn or artificial wake).
      await hub.discord.prisma.channel.create({ data: { id: thread.id, guildId: hub.discord.guildId, parentId: hub.channelId, type: 11, name: 'Imported swatch' } })
      const recorded = fs.readFileSync(sessionEventsFile({ dataDir: data, threadId: thread.id }), 'utf8').trim().split('\n')
      for (const line of recorded) {
        const e: ThreadEvent = JSON.parse(line).event
        if ((e.type === 'session.inbox.enqueued' || e.type === 'session.inbox.delivered') && e.data.inboxID === `msg_discord_${msg.id}`) held.push(e)
      }
      expect(held.map((e) => e.type)).toEqual(['session.inbox.enqueued', 'session.inbox.delivered'])
    }
    hubBot = await connectPeer()
    // The source turn finished before this peer existed. Adopt without sending a wake prompt.
    await adoptPeerSession(hubBot, { sessionId, held })
  }
  const receiver = hubBot!
  const hubThread = await waitFor({ label: 'peer bound', check: async () => receiver.store.getState().sessionThreads[sessionId] })
  if (mode === 'held first') expect(hubThread).toBe(thread.id)
  const history = async () => (await (await oc.client()).message.list({ sessionID: sessionId, order: 'asc' })).data
  const messages = await history()
  const drain = async (note: string, replay: typeof messages) => {
    receiver.eventLoop.dispatch(hubThread, { type: 'kimaki.replay', messages: replay, mirrorFromThread: thread.id, note })
    await waitForBotMessageContaining({ discord: hub.discord, threadId: hubThread, text: note })
  }
  await drain('first pass complete', [])
  expect(puts.length - before).toBe(1)
  await drain('history replay complete', messages)
  expect(puts.length - before).toBe(1)
  const req = puts[before]!
  expect([req.method, new URL(req.url).pathname]).toEqual(['PUT', `/hub/mirror/messages/${msg.id}`])
  const form = await req.formData()
  expect([...form.keys()]).toEqual(['payload_json', 'files[0]'])
  const json = String(form.get('payload_json'))
  expect(json).not.toContain(data)
  const payload = JSON.parse(json)
  expect(payload).toMatchObject({ id: msg.id, channel_id: hubThread, content: '', attachments: [{ id: imageId, filename, content_type: mime, size: image.length }] })
  expect((payload.flags ?? 0) & 8192).toBe(0)
  const file = form.get('files[0]')
  if (!file || typeof file === 'string') return expect.fail('no multipart image')
  expect([file.name, file.type]).toEqual([filename, mime])
  expect(Buffer.from(await file.arrayBuffer())).toEqual(image)
  const after = await history()
  expect(after.filter((m) => m.type === 'user').map((m) => m.text)).toEqual([''])
  expect(after.filter((m) => m.type === 'assistant')).toHaveLength(1)
  return (await source.discord.thread(thread.id).text()).split('\n').filter((s) => s.startsWith('[attachment:'))
}

test('a captionless upload arriving live gets one PUT and one turn including history replay', async () => {
  expect(await uploadCase('live first')).toMatchInlineSnapshot(`
    [
      "[attachment: swatch.png]",
    ]
  `)
}, 60_000)

test('a captionless upload first seen on adoption gets one PUT and one turn including repeated replay', async () => {
  expect(await uploadCase('history first')).toMatchInlineSnapshot(`
    [
      "[attachment: swatch.jpg]",
    ]
  `)
}, 60_000)

test('an imported same-ID thread copies a held image even when its inbox is already empty', async () => {
  expect(await uploadCase('held first')).toMatchInlineSnapshot(`
    [
      "[attachment: swatch.jpg]",
    ]
  `)
}, 60_000)
