// Fork: two isolated Kimakis share a test OpenCode. Capture the producer's PUT at the hub boundary.
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import type { BotHandle } from './main.ts'
import { replayEffects } from './thread-reducer.ts'
import { DEFAULT_PREFS } from './test/replay.ts'
import { saveAudioKeys } from './voice.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startFakeChatGPT, startFakeGemini, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, voiceUrl, waitFor, waitForBotMessageContaining, waitForFooter, warmUp, type FakeChatGPT, type FakeGemini, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const text = 'Read this note.'
const ogg = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'voice.ogg'))
const data = tempDataDir(), peer = tempDataDir()
let server: OpencodeTestServer, source: TestTwin, hub: TestTwin, whisper: FakeChatGPT, gemini: FakeGemini
let writer: BotHandle, reader: BotHandle
const puts: Request[] = []

beforeAll(async () => {
  ;[server, source, hub, whisper, gemini] = await Promise.all([startOpencodeTestServer({ matchers: [slowTextMatcher({ marker: 'hold-queue', text: 'Finished.', delayMs: 3500 })] }), startTwin({ gateway: false }), startTwin({ gateway: true }), startFakeChatGPT({ text }), startFakeGemini()])
  vi.stubEnv('KIMAKI_WHISPER_URL', `${whisper.baseUrl}/v1`)
  const origin = new URL(hub.discord.restUrl).origin
  const fetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin === origin && url.pathname.startsWith('/hub/mirror/')) {
      if (url.pathname.startsWith('/hub/mirror/messages/')) puts.push(new Request(input, init))
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    return fetch(input, init)
  })
  for (const [dir, twin] of [[data, source], [peer, hub]] as const) {
    await seedProjectChannel({ dataDir: dir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  }
  await warmUp({ server })
  ;[writer, reader] = await Promise.all([
    startTestBot({ dataDir: data, twin: source, server, geminiBaseUrl: gemini.baseUrl, mirror: { home: 'Discord', peerDataDirs: [peer] } }),
    startTestBot({ dataDir: peer, twin: hub, server, mirror: { home: 'Vocorum', peerDataDirs: [data] } }),
  ])
}, 60_000)

afterAll(async () => {
  await Promise.all([writer?.stop(), reader?.stop()])
  await Promise.all([source?.stop(), hub?.stop(), server?.stop(), whisper?.stop(), gemini?.stop()])
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const dir of [data, peer]) fs.rmSync(dir, { recursive: true, force: true })
})

test('Discord speech and identical typed input produce distinct copies and exactly two user prompts', async () => {
  const actor = source.discord.channel(source.channelId).user(TEST_USER_ID)
  const url = `data:audio/ogg;base64,${ogg.toString('base64')}`
  const voice = await actor.sendMessage({ content: '', attachments: [{ id: '7421', filename: 'memo.ogg', url, proxy_url: url, size: ogg.length, content_type: 'audio/ogg', duration_secs: 2.75 }] })
  const thread = await source.discord.channel(source.channelId).waitForThread({ timeout: 10_000 })
  await waitForFooter({ discord: source.discord, threadId: thread.id })
  const typed = await source.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({ content: text })
  await waitForFooter({ discord: source.discord, threadId: thread.id, count: 2 })
  await waitFor({ label: 'both mirror PUTs', check: async () => puts.length >= 2 })
  expect(await source.discord.thread(thread.id).text()).toMatchInlineSnapshot(`
    "--- from: user (tommy)
    [attachment: memo.ogg]
    --- from: assistant (TestBot)
    -# » **tommy:** Read this note.
    -# *using deterministic-provider/deterministic-v2 ⋅ build*
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*
    --- from: user (tommy)
    Read this note.
    --- from: assistant (TestBot)
    ok
    -# *main ⋅ Ns ⋅ deterministic-v2*"
  `)
  expect(puts.map((r) => [r.method, new URL(r.url).pathname])).toEqual([voice.id, typed.id].map((id) => ['PUT', `/hub/mirror/messages/${id}`]))
  const form = await puts[0]!.formData()
  const payload = JSON.parse(String(form.get('payload_json')))
  expect(payload).toMatchObject({ id: voice.id, content: text, flags: 8192, voice_note: { duration_secs: 2.75, attachment_id: '7421' } })
  const audio = form.get('files[0]')
  if (!audio || typeof audio === 'string') return expect.fail('no multipart audio')
  expect(audio.type).toBe('audio/ogg')
  expect(Buffer.from(await audio.arrayBuffer())).toEqual(ogg)
  const plain = await puts[1]!.json()
  expect(plain).toMatchObject({ id: typed.id, content: text, attachments: [] })
  expect(plain).not.toHaveProperty('flags')
  expect(plain).not.toHaveProperty('voice_note')
  // The starter note lives in the parent channel. Editing it must update the same copy, not prompt again.
  await actor.editMessage({ messageId: voice.id, content: 'Edited words.' })
  await waitFor({ label: 'edit of the starter note', check: async () => puts.length >= 3 })
  expect(puts[2]!.url).toBe(puts[0]!.url)
  const edit = await puts[2]!.formData()
  expect(JSON.parse(String(edit.get('payload_json')))).toMatchObject({ id: voice.id, content: 'Edited words.', flags: 8192, voice_note: payload.voice_note })
  expect(whisper.requests).toHaveLength(1)

  const sessionID = writer.store.getState().roots[thread.id]!
  const messages = (await (await server.client()).message.list({ sessionID, order: 'asc' })).data
  const users = messages.filter((m) => m.type === 'user')
  expect(users.map((m) => m.text)).toEqual([text, text])
  const replayed = (id: string) => replayEffects({ messages: users, prefs: DEFAULT_PREFS, note: '', peer: { home: 'Vocorum', threadId: id } }).flatMap((e) => e.type === 'send' && e.mirror ? [e.mirror] : [])
  expect(replayed(thread.id)).toMatchObject([{ messageId: voice.id, text, voiceNote: { durationSecs: 2.75, attachment: { id: '7421' } } }])
  expect(replayed('unrelated-thread')).toEqual([])
}, 60_000)

test('editing a busy thread’s queued voice note preserves the origin and delivers only the replacement', async () => {
  vi.stubEnv('KIMAKI_WHISPER_URL', undefined)
  vi.stubEnv('OPENAI_API_KEY', undefined)
  const saved = await saveAudioKeys({ db: writer.db, token: writer.token, gemini: 'fixture' })
  if (saved instanceof Error) throw saved
  const channel = source.discord.channel(source.channelId)
  await channel.user(TEST_USER_ID).sendMessage({ content: 'hold-queue' })
  const thread = await channel.waitForThread({ predicate: (t) => t.name === 'hold-queue', timeout: 10_000 })
  await waitForBotMessageContaining({ discord: source.discord, threadId: thread.id, text: '*using ' })
  const actor = source.discord.thread(thread.id).user(TEST_USER_ID)
  const voice = await actor.sendVoiceMessage({ url: voiceUrl({ transcription: 'First version', route: 'queue' }) })
  const copies = () => puts.filter((r) => r.url.endsWith(`/messages/${voice.id}`))
  await waitFor({ label: 'voice visible while queued', check: async () => copies().length > 0 })
  await actor.editMessage({ messageId: voice.id, content: 'Edited queued words.' })
  await waitForFooter({ discord: source.discord, threadId: thread.id, count: 2 })
  const sessionID = writer.store.getState().roots[thread.id]!
  const messages = (await (await server.client()).message.list({ sessionID, order: 'asc' })).data
  const users = messages.filter((m) => m.type === 'user')
  expect(users.map((m) => m.text)).toEqual(['hold-queue', 'Edited queued words.'])
  expect(users[1]?.metadata).toMatchObject({ discord: { messageId: voice.id, voiceNote: { transcript: 'Edited queued words.' } } })
  const payloads = await Promise.all(copies().map(async (r) => JSON.parse(String((await r.clone().formData()).get('payload_json')))))
  expect(payloads[0].content).toBe('First version')
  expect(payloads.at(-1).content).toBe('Edited queued words.')
  expect(payloads.every((p) => p.id === voice.id && p.flags === 8192 && p.voice_note.attachment_id === voice.attachments[0]!.id)).toBe(true)
  expect(gemini.requests).toHaveLength(1)
  expect((await source.discord.thread(thread.id).text()).split('\n').filter((line) => line === 'Edited queued words.')).toMatchInlineSnapshot(`
    [
      "Edited queued words.",
    ]
  `)
}, 60_000)
