import { expect, test } from 'vitest'

import { causeOf, resumeModels } from './run-resume.ts'
import { emptyView, reduce, type ThreadView } from './thread-reducer.ts'
import { DEFAULT_PREFS } from './test/replay.ts'

const sessionID = 'ses_root'
const durable = { aggregateID: sessionID, seq: 1, version: 1 as const }
const start = (view: ThreadView, at: number) => reduce({ view, prefs: DEFAULT_PREFS, event: { id: `s${at}`, created: at, durable, type: 'session.execution.started', data: { sessionID } } as never })
const fail = (view: ThreadView, at: number, error: { type: string; message: string; status?: number }) =>
  reduce({ view, prefs: DEFAULT_PREFS, event: { id: `f${at}`, created: at, durable, type: 'session.execution.failed', data: { sessionID, error } } as never })
const shown = (effects: readonly unknown[]) => effects.flatMap((e: any) => e.type === 'show' || e.type === 'edit' ? e.messages.map((m: any) => ({ type: e.type, key: e.key, content: m.content, ids: m.components.flatMap((r: any) => r.components.map((c: any) => c.custom_id)) })) : [])

test('causes match the failures seen in production', () => {
  expect(causeOf({ type: 'provider.transport', message: 'ECONNREFUSED: Unable to connect.' })).toEqual({ cause: 'network', resumable: true })
  expect(causeOf({ type: 'provider.content-filter', message: 'Provider blocked the response (cyber)' }).cause).toBe('blocked')
  expect(causeOf({ type: 'provider.auth', message: 'Refresh token expired' }).cause).toBe('login')
  expect(causeOf({ type: 'provider.auth', message: 'OAuth access token has expired.', status: 401 }).cause).toBe('login')
  expect(causeOf({ type: 'provider.invalid-request', message: 'This model does not support assistant message prefill.', status: 400 })).toEqual({ cause: 'request', resumable: true })
  expect(causeOf({ type: 'compaction.failed', message: 'Compaction summary reached the output token limit' })).toEqual({ cause: 'request', resumable: false })
  expect(causeOf({ type: 'provider.error', message: 'overloaded', status: 529 }).cause).toBe('network')
})

test('a failed run shows Resume; the next run started some other way retires it', () => {
  let view = emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false })
  view = start(view, 1_000).view
  const failed = fail(view, 2_000, { type: 'provider.transport', message: 'ECONNRESET' })
  expect(shown(failed.effects)).toEqual([{ type: 'show', key: 'run-resume:1jk', content: '-# ✗ ECONNRESET', ids: ['run-resume:1jk:network'] }])
  const next = start(failed.view, 3_000)
  expect(shown(next.effects)).toEqual([{ type: 'edit', key: 'run-resume:1jk', content: '-# ✗ ECONNRESET\n-# A newer run started', ids: [] }])
  expect(next.view.failure).toBeNull()
})

test('login offers the steps and Resume; a request error with no fix offers nothing', () => {
  const view = emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false })
  expect(shown(fail(view, 2_000, { type: 'provider.auth', message: 'Refresh token expired' }).effects)[0]!.ids).toEqual(['run-resume:1jk:login', 'run-resume:1jk:network'])
  expect(shown(fail(view, 2_000, { type: 'compaction.failed', message: 'Compaction summary reached the output token limit' }).effects)[0]!.ids).toEqual([])
})

test('the resume note, seen on either chat, marks the line resumed by its presser', () => {
  let view = emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false })
  view = fail(view, 2_000, { type: 'provider.transport', message: 'ECONNRESET' }).view
  const note = reduce({ view, prefs: DEFAULT_PREFS, event: { id: 'n', created: 2_500, durable, type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_n', item: { id: 'msg_n', sessionID, time: { created: 2_500 }, type: 'synthetic', delivery: 'steer', payload: { text: 'Continue', metadata: { kimakiResume: { attempt: '1jk', by: 'Xipz' } } } } } } as never })
  expect(shown(note.effects)).toEqual([{ type: 'edit', key: 'run-resume:1jk', content: '-# ✗ ECONNRESET\n-# Resumed by Xipz', ids: [] }])
  expect(shown(start(note.view, 3_000).effects)).toEqual([])
})

test('a blocked run offers the thread\'s recent models, then the preferred ones, then the rest, never the blocked one', () => {
  const models = { 'a/one': { name: 'One' }, 'a/two': { name: 'Two' }, 'b/three': { name: 'Three' }, 'b/four': { name: 'Four' } }
  expect(resumeModels({ models, first: ['b/four', 'a/one', 'gone/model', 'b/three'], blocked: 'a/one' }).map(([ref]) => ref)).toEqual(['b/four', 'b/three', 'a/two'])
})
