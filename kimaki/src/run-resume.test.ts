import { expect, test } from 'vitest'

import { causeOf, failureMessage, resumeModels } from './run-resume.ts'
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
  expect(causeOf({ type: 'compaction.failed', message: 'Compaction summary reached the output token limit' })).toEqual({ cause: 'network', resumable: true })
  // An API key out of credit answers 400: it is the account, not the request.
  expect(causeOf({ type: 'provider.invalid-request', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.', status: 400 })).toEqual({ cause: 'account', resumable: true })
  expect(causeOf({ type: 'provider.unknown', message: 'You exceeded your current quota, please check your plan and billing details.', status: 429 }).cause).toBe('account')
  expect(causeOf({ type: 'provider.quota', message: 'limit reached' }).cause).toBe('account')
  expect(causeOf({ type: 'provider.unknown', message: 'Forbidden', status: 403 }).cause).toBe('account')
  // A saved login that cannot renew fails at the token service with a 400.
  expect(causeOf({ type: 'provider.unknown', message: 'Claude Pro/Max login failed: token endpoint returned 400: {"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}' }).cause).toBe('login')
  expect(causeOf({ type: 'provider.unknown', message: 'Model unavailable: subq/subq-savant-1.4#max' }).cause).toBe('model')
  expect(causeOf({ type: 'provider.invalid-request', message: 'model: claude-old-1 not found', status: 404 }).cause).toBe('model')
  // A malformed request stays without a button: resuming would fail the same way.
  expect(causeOf({ type: 'provider.invalid-request', message: 'messages.3.content: text content blocks must be non-empty', status: 400 })).toEqual({ cause: 'request', resumable: false })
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
  // A failed summary can be written again; a malformed request would fail the same way.
  expect(shown(fail(view, 2_000, { type: 'compaction.failed', message: 'Compaction summary reached the output token limit' }).effects)[0]!.ids).toEqual(['run-resume:1jk:network'])
  expect(shown(fail(view, 2_000, { type: 'provider.invalid-request', message: 'messages.3.content: text content blocks must be non-empty', status: 400 }).effects)[0]!.ids).toEqual([])
  // Fork: an API key out of credit (a 400) gets Resume, not a bare error line.
  expect(shown(fail(view, 2_000, { type: 'provider.invalid-request', message: 'Your credit balance is too low to access the Anthropic API.', status: 400 }).effects)[0]!.ids[0]).toBe('run-resume:1jk:account')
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

const retry = (view: ThreadView, at: number, waitMs: number, error = { type: 'provider.rate-limit', message: "This request would exceed your account's rate limit" }) =>
  reduce({ view, prefs: DEFAULT_PREFS, event: { id: `r${at}`, created: at, type: 'session.retry.scheduled', data: { sessionID, assistantMessageID: 'msg_a', attempt: 2, at: at + waitMs, error } } as never })

test('a long wait says when it retries and offers Retry now and other models; a short one stays a plain line', () => {
  const view = start(emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false }), 1_000).view
  const short = retry(view, 2_000, 9_000)
  expect(short.effects).toEqual([{ type: 'send', text: "-# retrying in 9s (attempt 2): This request would exceed your account's rate limit" }])
  expect(short.view.waiting).toBeNull()
  const long = retry(view, Date.UTC(2026, 11, 2, 1, 26), 211_158_000)
  const [line] = shown(long.effects)
  const until = Math.round((Date.UTC(2026, 11, 2, 1, 26) + 211_158_000) / 1000)
  expect(line!.content.split('\n')[0]).toBe(`-# retrying <t:${until}:R>, <t:${until}:f> (attempt 2): This request would exceed your account's rate limit`)
  expect(line!.ids[0]).toMatch(/^run-resume:[0-9a-z]+:wait$/)
  expect(line!.ids).toHaveLength(2)
  expect((long.effects.find((e: any) => e.type === 'show') as any).notify).toBe(true)
})

test('the waiting line loses its controls when the retry happens, when another run starts, or says who retried', () => {
  const view = start(emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false }), 1_000).view
  const waiting = retry(view, 2_000, 600_000).view
  const key = `run-resume:${(2_000).toString(36)}`
  // A user message interrupts and starts a new run.
  expect(shown(start(waiting, 5_000).effects)).toEqual([{ type: 'edit', key, content: expect.not.stringContaining('\n'), ids: [] }])
  // The retry time passes and the run goes on.
  const later = reduce({ view: waiting, prefs: DEFAULT_PREFS, event: { id: 'ok', created: 700_000, durable, type: 'session.execution.succeeded', data: { sessionID } } as never })
  expect(shown(later.effects)[0]).toMatchObject({ type: 'edit', key, ids: [] })
  // Retry now: the note names who pressed.
  const note = reduce({ view: waiting, prefs: DEFAULT_PREFS, event: { id: 'n', created: 3_000, durable, type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_n', item: { id: 'msg_n', sessionID, time: { created: 3_000 }, type: 'synthetic', delivery: 'steer', payload: { text: 'Continue', metadata: { kimakiResume: { attempt: (2_000).toString(36), by: 'Xipz' } } } } } } as never })
  expect(shown(note.effects)[0]!.content).toMatch(/\n-# Retried now by Xipz$/)
  expect(note.view.waiting).toBeNull()
})

test('a wait caused by a bad login offers the login steps first', () => {
  const view = start(emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false }), 1_000).view
  const ids = shown(retry(view, 2_000, 600_000, { type: 'provider.auth', message: 'Refresh token not found or invalid' }).effects)[0]!.ids
  expect(ids.slice(0, 2)).toEqual([`run-resume:${(2_000).toString(36)}:login`, `run-resume:${(2_000).toString(36)}:wait`])
})

test('fork: a run that died on an empty account offers Resume and other models; an unavailable model offers other models', () => {
  const models = { 'anthropic/claude-opus-5-5': { name: 'Opus' }, 'local/fast': { name: 'Local fast' } }
  const failure = { attempt: 'a7', cause: 'account' as const, text: '✗ Your credit balance is too low', message: 'Your credit balance is too low', model: 'anthropic/claude-opus-5-5' }
  const shown = failureMessage({ failure, models })
  expect(shown.content).toContain('out of credit or at its limit')
  const ids = JSON.stringify(shown.components)
  expect(ids).toContain('run-resume:a7:account')
  expect(ids).toContain('local/fast')
  expect(ids).not.toContain('"value":"anthropic/claude-opus-5-5"')
  expect(shown.components).toHaveLength(2)
  // No other model configured: Resume alone.
  expect(failureMessage({ failure, models: { 'anthropic/claude-opus-5-5': { name: 'Opus' } } }).components).toHaveLength(1)
  const gone = failureMessage({ failure: { ...failure, cause: 'model' }, models })
  expect(gone.content).toContain('This model is not available')
  expect(gone.components).toHaveLength(1)
  expect(JSON.stringify(gone.components)).toContain('run-resume:a7:model')
})

test('fork: Resume and Retry now are green (go actions), How to log in stays grey', async () => {
  const { ButtonStyle } = await import('discord.js')
  const { waitingMessage } = await import('./run-resume.ts')
  const failure = { attempt: 'a9', cause: 'network' as const, text: '✗ ECONNRESET', message: 'ECONNRESET', model: null }
  const resume = JSON.stringify(failureMessage({ failure, models: {} }).components)
  expect(resume).toContain('Resume')
  expect(resume).toContain(`"style":${ButtonStyle.Success}`)
  const waiting = JSON.stringify(waitingMessage({ waiting: { attempt: 'a9', cause: 'login', text: 'retrying', model: null, until: 0 } as never, models: {} }).components)
  expect(waiting).toContain(`"custom_id":"run-resume:a9:wait","label":"Retry now","style":${ButtonStyle.Success}`)
  expect(waiting).toContain(`"label":"How to log in","style":${ButtonStyle.Secondary}`)
})

test('fork: every control of a failure or waiting line has its own custom id (Discord refuses duplicates)', async () => {
  const { waitingMessage } = await import('./run-resume.ts')
  const models = { 'anthropic/claude-opus-5-5': { name: 'Opus' }, 'local/fast': { name: 'Local fast' } }
  const ids = (message: { components?: readonly unknown[] }) => [...JSON.stringify(message.components).matchAll(/"custom_id":"([^"]+)"/g)].map((match) => match[1])
  const lines = [
    waitingMessage({ waiting: { attempt: 'w1', cause: 'account', text: 'retrying', model: 'anthropic/claude-opus-5-5', until: 0 } as never, models }),
    waitingMessage({ waiting: { attempt: 'w2', cause: 'login', text: 'retrying', model: 'anthropic/claude-opus-5-5', until: 0 } as never, models }),
    failureMessage({ failure: { attempt: 'f1', cause: 'account', text: '✗ credit', message: 'credit', model: 'anthropic/claude-opus-5-5' }, models }),
  ]
  for (const line of lines) {
    const all = ids(line)
    expect(all.length).toBeGreaterThan(1)
    expect(new Set(all).size).toBe(all.length)
  }
})

test('fork: out of credit with the next try far off ends the run with the Resume line; a usage limit still waits; a short wait retries', () => {
  const view = start(emptyView({ sessionId: sessionID, channelId: 'channel', directory: '/project', isNew: false, coordinator: false }), 1_000).view
  const credit = { type: 'provider.unknown', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' }
  const stopped = retry(view, 2_000, 3_600_000, credit)
  expect(stopped.effects.find((e: any) => e.type === 'stop-run')).toEqual({ type: 'stop-run', sessionId: sessionID, at: 2_000 })
  const [line] = shown(stopped.effects)
  expect(line!.content).toContain('out of credit or at its limit')
  expect(line!.ids[0]).toBe(`run-resume:${(2_000).toString(36)}:account`)
  expect(stopped.view.waiting).toBeNull()
  expect(stopped.view.failure?.cause).toBe('account')
  // The interrupt that follows shows nothing and keeps the Resume line pressable.
  const ended = reduce({ view: stopped.view, prefs: DEFAULT_PREFS, event: { id: 'i', created: 2_500, durable, type: 'session.execution.interrupted', data: { sessionID, reason: 'user' } } as never })
  expect(shown(ended.effects)).toEqual([])
  expect(ended.view.failure?.attempt).toBe((2_000).toString(36))
  expect(ended.view.turn).toBeNull()
  // A usage limit resets by itself: it waits as before.
  const limit = retry(view, 2_000, 3_600_000)
  expect(limit.effects.some((e: any) => e.type === 'stop-run')).toBe(false)
  expect(limit.view.waiting).not.toBeNull()
  // A credit error retried within minutes is left to retry.
  expect(retry(view, 2_000, 30_000, credit).effects.some((e: any) => e.type === 'stop-run')).toBe(false)
})
