// Fork: the same captionless upload can first appear as an inbox event or a pending snapshot.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { mirrorPrompt } from './mirror.ts'
import { emptyView, reduce, type ThreadEvent } from './thread-reducer.ts'
import { DEFAULT_PREFS, loadFixture } from './test/replay.ts'

const files = [{ id: '501', name: 'one.png', path: '/fixture/attachments/73/0-one.png', contentType: 'image/png' }, { id: '503', name: 'two.jpg', path: '/fixture/attachments/73/1-two.jpg', contentType: 'image/jpeg' }]

function fixture(attachments = files, messageId = '73') {
  const events = loadFixture('queue-plain.events.jsonl')
  const e = events.find((ev) => ev.type === 'session.inbox.enqueued' && ev.data.item.delivery === 'queue')
  if (e?.type !== 'session.inbox.enqueued' || e.data.item.type !== 'user') throw Error('fixture needs a user enqueue')
  const { sessionID, inboxID } = e.data
  const item = { ...e.data.item, payload: { text: '', metadata: { discord: { home: 'Discord', username: 'artist', userId: '71', threadId: '75', messageId, attachments } } } }
  const enqueue = { ...e, data: { ...e.data, item } }
  const snapshot = { type: 'kimaki.snapshot' as const, at: e.created, directory: null, activeSessionIds: [sessionID], activeShellIds: [], sessions: [{ sessionId: sessionID, forms: [], permissions: [], inbox: [{ ...item, id: inboxID, sessionID, time: { created: e.created } }] }] }
  const deliver = events.find((ev) => ev.type === 'session.inbox.delivered' && ev.data.inboxID === inboxID)!
  const view = emptyView({ sessionId: sessionID, channelId: '74', directory: '.', isNew: false, coordinator: false, home: 'Vocorum' })
  const busy = reduce({ view, event: { ...snapshot, sessions: [] }, prefs: DEFAULT_PREFS }).view
  return { enqueue, snapshot, deliver, busy }
}

test.each(['enqueue', 'cold snapshot'] as const)('a queued upload first seen on %s is copied once across hydrate, duplicate enqueue and delivery', (first) => {
  const { enqueue, snapshot, deliver, busy } = fixture()
  const events: ThreadEvent[] = [first === 'enqueue' ? enqueue : snapshot, snapshot, enqueue, deliver]
  let view = busy
  const output = events.flatMap((event) => {
    const next = reduce({ view, event, prefs: DEFAULT_PREFS })
    view = next.view
    return next.effects
  })
  expect(output).toEqual([{ type: 'send', echo: true, text: '', mirror: { messageId: '73', userId: '71', username: 'artist', label: 'artist (Discord)', text: '', files } }])
  expect(view.inbox).toHaveLength(0)
})

test('empty input without files or without a source message cannot produce an upload', () => {
  for (const { busy, enqueue, snapshot } of [fixture([]), fixture(files, 'generated-id')]) {
    for (const event of [enqueue, snapshot]) {
      const { effects } = reduce({ view: busy, event, prefs: DEFAULT_PREFS })
      expect(effects.filter((e) => e.type === 'send' && e.mirror)).toEqual([])
    }
  }
})

test('legacy attachment metadata sends original JPEG bytes; a missing original leaves no blank copy', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-upload-'))
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(null, { status: init?.method === 'PUT' ? 204 : 404 }))
  onTestFinished(async () => { fetch.mockRestore(); await fs.rm(dir, { recursive: true, force: true }) })
  const id = '691', saved = path.join(dir, 'attachments', id)
  const file = { name: 'swatch.jpg', path: path.join(saved, '0-swatch.jpg') }
  const prompt = { messageId: id, userId: '71', username: 'artist', label: 'artist (Discord)', text: '', files: [file] }
  const send = mirrorPrompt({ hubUrl: 'http://hub.invalid', token: 'fixture', peerDataDirs: [dir] })
  const writes = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT')
  expect(await send('74', prompt)).toBe(false)
  expect(writes()).toHaveLength(0)
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  await fs.mkdir(saved, { recursive: true })
  await fs.writeFile(file.path, bytes)
  expect(await send('74', prompt)).toBe(true)
  expect(writes()).toHaveLength(1)
  const form = writes()[0]?.[1]?.body
  if (!(form instanceof FormData)) return expect.fail('missing multipart body')
  const image = form.get('files[0]')
  if (!image || typeof image === 'string') return expect.fail('missing image bytes')
  expect(image.type).toBe('image/jpeg')
  expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes)
})
