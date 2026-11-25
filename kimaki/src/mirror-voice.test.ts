// Fork: exercise the producer at the HTTP boundary, without a real hub, Discord or transcriber.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { cacheVoiceSource, followPeerPrompt, mirrorPrompt } from './mirror.ts'
import { emptyView, reduce, type Effect, type ThreadView } from './thread-reducer.ts'
import { DEFAULT_PREFS, loadFixture } from './test/replay.ts'
import type { MirroredPrompt } from './queue.ts'

const note = { transcript: 'Same words.', durationSecs: 2.75, attachment: { id: '7421', name: 'memo.ogg', contentType: 'audio/ogg' } }
const base = { userId: '51', username: 'listener', home: 'Discord', messageId: '6401', threadId: '42' }
const mirrors = (effects: Effect[]) => effects.flatMap((e) => e.type === 'send' && e.mirror ? [e.mirror] : [])
const empty = (sessionId: string, home = 'Vocorum') => emptyView({ sessionId, channelId: '41', directory: '.', isNew: false, coordinator: false, home })

function recordedQueue() {
  const event = loadFixture('queue-plain.events.jsonl').find((e) => e.type === 'session.inbox.enqueued' && e.data.item.delivery === 'queue')
  if (event?.type !== 'session.inbox.enqueued' || event.data.item.type !== 'user') throw Error('missing queued user in fixture')
  const payload = { text: 'Model-only routing prefix.\nSame words.', metadata: { discord: { ...base, voiceNote: note } } }
  const item = { ...event.data.item, payload }
  const enqueued = { ...event, data: { ...event.data, item } }
  const { sessionID, inboxID } = event.data
  const stored = { ...item, id: inboxID, sessionID, time: { created: event.created } }
  const snapshot = { type: 'kimaki.snapshot' as const, at: event.created, activeSessionIds: [sessionID], activeShellIds: [], directory: null, sessions: [{ sessionId: sessionID, inbox: [stored], forms: [], permissions: [] }] }
  return { sessionID, enqueued, snapshot }
}

test.each(['enqueue', 'cold snapshot'] as const)('a queued note first seen by %s stays spoken through delivery', (first) => {
  const { sessionID, enqueued, snapshot } = recordedQueue()
  const fold = (view: ThreadView, event: Parameters<typeof reduce>[0]['event']) => reduce({ view, event, prefs: DEFAULT_PREFS })
  const busy = fold(empty(sessionID), { ...snapshot, sessions: [] }).view
  const peer = fold(busy, first === 'enqueue' ? enqueued : snapshot)
  expect(mirrors(peer.effects)).toEqual([{ messageId: base.messageId, userId: '51', username: 'listener', label: 'listener (Discord)', text: note.transcript, files: [], voiceNote: note }])
  expect(peer.view.inbox[0]?.mirror?.voiceNote).toEqual(note)
  expect(fold(peer.view, snapshot).effects).toEqual([])
  const delivered = loadFixture('queue-plain.events.jsonl').find((e) => e.type === 'session.inbox.delivered' && e.data.inboxID === enqueued.data.inboxID)!
  expect(mirrors(fold(peer.view, delivered).effects)).toEqual([])
  expect(fold(empty(sessionID, 'Discord'), snapshot).view.inbox[0]?.voiceNote).toEqual(note)
})

async function fixture(id: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-mirror-'))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  const requests: Request[] = []
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    requests.push(new Request(url, init))
    return new Response(null, { status: 204 })
  })
  onTestFinished(() => { fetch.mockRestore() })
  const bot = { hubUrl: 'http://hub.invalid', token: 'fixture', peerDataDirs: [dir], effects: { editEcho: async () => false } }
  const prompt: MirroredPrompt = { messageId: id, userId: base.userId, username: base.username, label: 'listener (Discord)', text: note.transcript, files: [], voiceNote: note }
  const put = mirrorPrompt(bot)
  return { dir, prompt, requests, send: (p = prompt) => put(base.threadId, p), edit: (text: string) => followPeerPrompt(bot, { messageId: id, text }) }
}

test('create and edit PUT the original bytes, MIME and source IDs using multipart indices', async () => {
  const { dir, prompt, requests, send, edit } = await fixture('6402')
  const audio = await fs.readFile(path.join(import.meta.dirname, 'fixtures', 'voice.ogg'))
  await cacheVoiceSource(dir, prompt.messageId, note.attachment.id, audio)
  const sidecar = path.join(dir, 'ordinary.txt')
  await fs.writeFile(sidecar, 'ordinary attachment')
  prompt.files.push({ name: 'ordinary.txt', path: sidecar })
  // Even a fast edit arriving before the multipart PUT finishes follows it.
  await Promise.all([send(), edit('Corrected words.')])
  await send() // delayed replay of the original must not undo the edit
  expect(requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual(Array(3).fill(['PUT', `/hub/mirror/messages/${prompt.messageId}`]))
  for (const [i, request] of requests.entries()) {
    const form = await request.formData()
    expect([...form.keys()]).toEqual(['payload_json', 'files[0]', 'files[1]'])
    const json = String(form.get('payload_json'))
    expect(json).not.toContain(dir)
    const payload = JSON.parse(json)
    expect(payload).toMatchObject({ id: prompt.messageId, channel_id: base.threadId, flags: 8192, content: i ? 'Corrected words.' : note.transcript,
      voice_note: { duration_secs: 2.75, attachment_id: '7421' }, attachments: [{ filename: 'ordinary.txt' }, { id: '7421', filename: 'memo.ogg', content_type: 'audio/ogg', duration_secs: 2.75 }] })
    if (i) expect(payload.edited_timestamp).toBeTypeOf('string')
    const part = form.get('files[1]')
    if (!part || typeof part === 'string') return expect.fail('missing original audio')
    expect([part.name, part.type]).toEqual(['memo.ogg', 'audio/ogg'])
    expect(Buffer.from(await part.arrayBuffer())).toEqual(audio)
  }
})

test('missing audio carries only known duration and transcript, including on edit; typed twins stay unflagged', async () => {
  const { dir, prompt, requests, send, edit } = await fixture('6403')
  const other = path.join(dir, 'not-the-source.ogg')
  await fs.writeFile(other, 'unrelated file')
  prompt.files.push({ name: 'memo.ogg', path: other })
  await send()
  await edit('') // a native note has no content on an attachment-only update
  await edit('Edited transcript.')
  await send({ ...prompt, messageId: '6404', files: [], voiceNote: undefined })
  await send({ ...prompt, messageId: '6405', voiceNote: { transcript: note.transcript } })
  expect(requests.map((r) => [r.method, r.headers.get('content-type')])).toEqual(Array(4).fill(['PUT', 'application/json']))
  const [first, changed, typed, unknown] = await Promise.all(requests.map((r) => r.json()))
  for (const [p, text] of [[first, note.transcript], [changed, 'Edited transcript.']]) {
    expect(p).toMatchObject({ id: prompt.messageId, content: text, flags: 8192, attachments: [] })
    expect(p).toHaveProperty('voice_note', { duration_secs: 2.75 })
  }
  expect(typed).toHaveProperty('content', note.transcript)
  expect(typed).not.toHaveProperty('flags')
  expect(typed).not.toHaveProperty('voice_note')
  expect(unknown).toMatchObject({ content: note.transcript, flags: 8192, attachments: [] })
  expect(unknown).not.toHaveProperty('voice_note')
})
