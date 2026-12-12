// Fork: the live block on the hub never shows a tool as a bare name.
import { afterEach, expect, test, vi } from 'vitest'

import { createHubLive, liveTools } from './hub-live.ts'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function fixture(send: () => Promise<Response>) {
  vi.useFakeTimers()
  const bodies: Array<{ reasoning: null | { offset: number; text: string }; run: string }> = []
  vi.stubGlobal('fetch', (_: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return send() })
  const live = createHubLive({ hubUrl: 'http://hub.test' })
  let emit!: (event: unknown) => void
  live.start({ opencode: { subscribe(fn: typeof emit) { emit = fn } }, store: { getState: () => ({ roots: { t: 's' }, sessionThreads: { s: 't' } }) } } as never)
  live.setOn(true)
  return { bodies, live, event(type: string, ordinal = 1, delta = '') {
    emit({ type: `session.${type}`, id: `r${ordinal}`, data: { sessionID: 's', assistantMessageID: 'a', ordinal, delta } })
  } }
}

test('a failed end waits behind backoff but goes before the next run, even across hello', async () => {
  const { event, bodies, live } = fixture(vi.fn(async () => Response.json({})).mockRejectedValueOnce(new Error('down')))
  event('execution.started'); event('execution.succeeded')
  await vi.advanceTimersByTimeAsync(100)
  expect(bodies).toHaveLength(1)
  event('reasoning.started', 2)
  live.setOn(true)
  await vi.advanceTimersByTimeAsync(100)
  expect(bodies.map(b => [b.run, b.reasoning])).toEqual([['r1', null], ['r1', null], ['r2', expect.anything()]])
})

test('late length for another block cannot trim its successor', async () => {
  const pending = Promise.withResolvers<Response>()
  const { event, bodies } = fixture(vi.fn(async () => Response.json({})).mockReturnValueOnce(pending.promise))
  event('reasoning.started')
  await vi.advanceTimersByTimeAsync(100)
  event('reasoning.started', 2); event('reasoning.delta', 2, 'whole')
  pending.resolve(Response.json({ length: 3 }))
  await vi.advanceTimersByTimeAsync(100)
  expect(bodies.at(-1)?.reasoning).toMatchObject({ offset: 0, text: 'whole' })
})

test('a tool shows once it is called, with its title; one whose input is still streaming (or was cut off) does not', () => {
  expect(liveTools([
    { id: 'a', name: 'shell', title: 'New worktree', status: 'done', called: true },
    { id: 'b', name: 'shell', status: 'running' },
    { id: 'c', name: 'read', title: 'src/a.ts', status: 'running', called: true },
  ])).toEqual([
    { id: 'a', name: 'shell', title: 'New worktree', status: 'done' },
    { id: 'c', name: 'read', title: 'src/a.ts', status: 'running' },
  ])
})
