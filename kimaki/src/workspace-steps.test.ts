import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { createEventRecorder } from './session-events.ts'
import type { ThreadEvent } from './thread-reducer.ts'

test('Vocorum keeps one row per call through replay, cleanup and recorder rollover; Discord stays transient', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steps-')),
    other = fs.mkdtempSync(path.join(os.tmpdir(), 'steps-'))
  const hub = createEventRecorder({ dataDir: dir, workspace: true }),
    discord = createEventRecorder({ dataDir: other })
  const root = 'session_a',
    thread = '1234567890'
  let n = 0
  const emit = (type: string, data: Record<string, unknown> = {}, seq = ++n, source = root, belongs = true) => {
    const e = {
      type,
      id: 'event_' + seq,
      created: 1700000000000 + seq,
      durable: { aggregateID: source, seq, version: 1 },
      data: { sessionID: source, assistantMessageID: 'answer', id: 'call', ordinal: 0, ...data },
    } as unknown as ThreadEvent
    hub.record(thread, e, root, belongs)
    discord.record(thread, e, root, belongs)
  }
  try {
    emit('session.execution.started')
    emit('session.reasoning.started')
    emit('session.reasoning.ended', { text: 'private fixture' })
    emit('session.tool.input.started', { name: 'shell' })
    const called = ++n
    emit('session.tool.called', { input: { description: 'Check the orchard plan', command: 'private fixture' } }, called)
    emit('session.tool.success', { content: [{ text: 'private fixture' }] })
    emit('session.tool.called', { input: { description: 'Check the orchard plan' } }, called)
    emit('session.tool.called', { id: 'child', input: { description: 'Read the map' } }, ++n, 'related_child')
    emit('session.tool.failed', { id: 'child' }, ++n, 'related_child')
    emit('session.tool.called', { input: { description: 'another private fixture' } }, ++n, 'unrelated', false)
    emit('session.text.ended', { text: 'private fixture' })
    emit('session.execution.succeeded')
    await hub.close()
    await discord.close()
    expect(fs.existsSync(path.join(other, 'workspace-steps.sqlite'))).toBe(false)
    fs.truncateSync(path.join(dir, 'session-events', thread + '.jsonl'))
    const db = new DatabaseSync(path.join(dir, 'workspace-steps.sqlite'), { readOnly: true })
    try {
      const rows = db.prepare('select kind,tool,label,outcome,at,ended from steps order by id').all()
      expect(rows.map((r) => r.kind)).toEqual(['edge', 'thinking', 'tool', 'tool', 'edge', 'edge'])
      expect(rows[2]).toMatchObject({ tool: 'shell', label: 'Check the orchard plan', outcome: 'done' })
      expect(rows[3]?.outcome).toBe('failed')
      expect(JSON.stringify(rows)).not.toContain('private fixture')
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test('Steps stores the description label but never results, reasoning, replies or errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steps-fields-'))
  const recorder = createEventRecorder({ dataDir: dir, workspace: true })
  const root = 'session_test', thread = '4321'
  let seq = 0
  const send = (type: string, data: Record<string, unknown>) => {
    seq++
    recorder.record(thread, { type, id: `event_${seq}`, created: 1700000000000 + seq, durable: { aggregateID: root, seq, version: 1 }, data: { sessionID: root, assistantMessageID: 'answer', ...data } } as unknown as ThreadEvent, root, true)
  }
  const command = 'printf fixture_private_value'
  try {
    for (const [id, tool, input] of [
      ['normal', 'shell', { description: 'Check the sample', command }],
      ['missing', 'shell', { command }],
    ] as const) {
      send('session.tool.input.started', { id, name: tool })
      send('session.tool.called', { id, input })
      send('session.tool.success', { id, content: [{ text: 'fixture_private_result' }], metadata: { title: 'fixture_private_result_title' } })
    }
    send('session.reasoning.ended', { ordinal: 2, text: 'fixture_private_reasoning' })
    send('session.text.ended', { text: 'fixture_private_reply' })
    send('session.execution.failed', { error: { message: 'fixture_private_failure' } })
    await recorder.close()
    const db = new DatabaseSync(path.join(dir, 'workspace-steps.sqlite'), { readOnly: true })
    try {
      const rows = db.prepare('SELECT * FROM steps ORDER BY id').all()
      expect(rows.filter((r) => r.kind === 'tool').map((r) => r.label)).toEqual(['Check the sample', null])
      expect(JSON.stringify(rows)).not.toContain('fixture_private')
    } finally { db.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
