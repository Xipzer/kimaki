// Fork: a refresh answer is never lost and a token is never asked about twice at once.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { requestRefreshAt } from './index.ts'
import { RefreshFailure, createRefresher, tokenHash, type Tokens } from './refresh.ts'

const dirs: string[] = []
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-')); dirs.push(d); return d }
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

const HOUR = 3_600_000
// A provider with single-use refresh tokens: an answer replaces the token it was asked with.
function provider({ now }: { now: () => number }) {
  const valid = new Set(['rt-0'])
  let n = 0
  const calls: string[] = []
  const answer = (token: string): Tokens | RefreshFailure => {
    calls.push(token)
    if (!valid.has(token)) return new RefreshFailure('token endpoint returned 400: {"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}', true)
    valid.delete(token)
    n++
    valid.add(`rt-${n}`)
    return { access: `at-${n}`, refresh: `rt-${n}`, expires: now() + 8 * HOUR }
  }
  return { calls, answer, valid }
}
const files = (dir: string, kind: string) => { try { return fs.readdirSync(path.join(dir, kind)) } catch { return [] } }

test('an answer is on disk before it is returned, and dropped once OpenCode asks about the token it carries', async () => {
  const dir = tempDir(), clock = { t: 1_000_000 }, p = provider({ now: () => clock.t })
  const r = createRefresher({ dir, now: () => clock.t, request: async (token) => p.answer(token) })
  expect(await r.refresh('rt-0')).toEqual({ access: 'at-1', refresh: 'rt-1', expires: clock.t + 8 * HOUR })
  expect(files(dir, 'journal')).toEqual([`${tokenHash('rt-0')}.json`])
  expect(fs.statSync(path.join(dir, 'journal', `${tokenHash('rt-0')}.json`)).mode & 0o777).toBe(0o600)
  expect(files(dir, 'in-flight')).toEqual([])
  // Eight hours on OpenCode refreshes the token it stored: the first answer is no longer needed.
  clock.t += 8 * HOUR
  expect(await r.refresh('rt-1')).toMatchObject({ refresh: 'rt-2' })
  expect(files(dir, 'journal')).toEqual([`${tokenHash('rt-1')}.json`])
})

test('OpenCode gave up waiting: the late answer is kept, later callers join the same request, nobody asks twice', async () => {
  const dir = tempDir(), p = provider({ now: Date.now })
  const gate = Promise.withResolvers<void>()
  const r = createRefresher({ dir, request: async (token) => { await gate.promise; return p.answer(token) } })
  const first = r.refresh('rt-0') // OpenCode drops this one after 30 s
  const second = r.refresh('rt-0') // and asks again
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(files(dir, 'in-flight')).toHaveLength(1)
  gate.resolve()
  expect(await second).toMatchObject({ refresh: 'rt-1' })
  expect(await first).toMatchObject({ refresh: 'rt-1' })
  // Still holding the old token (the answer was dropped): the journal answers, the provider is not asked.
  expect(await r.refresh('rt-0')).toMatchObject({ access: 'at-1', refresh: 'rt-1' })
  expect(p.calls).toEqual(['rt-0'])
})

test('OpenCode stopped between the answer and its store: after a restart the old token still leads to the new one', async () => {
  const dir = tempDir(), p = provider({ now: Date.now })
  await createRefresher({ dir, request: async (token) => p.answer(token) }).refresh('rt-0')
  const afterRestart = createRefresher({ dir, request: async (token) => p.answer(token) })
  expect(await afterRestart.refresh('rt-0')).toMatchObject({ access: 'at-1', refresh: 'rt-1' })
  expect(p.calls).toEqual(['rt-0'])
})

test('a kept answer that has aged out is renewed from the token it holds, not from the dead old one', async () => {
  const dir = tempDir(), clock = { t: 1_000_000 }, p = provider({ now: () => clock.t })
  const r = createRefresher({ dir, now: () => clock.t, request: async (token) => p.answer(token) })
  await r.refresh('rt-0')
  clock.t += 3 * 24 * HOUR
  expect(await r.refresh('rt-0')).toMatchObject({ access: 'at-2', refresh: 'rt-2' })
  expect(p.calls).toEqual(['rt-0', 'rt-1'])
  // And once more from the same stale start: both hops are on disk.
  expect(await r.refresh('rt-0')).toMatchObject({ access: 'at-2', refresh: 'rt-2' })
  expect(p.calls).toEqual(['rt-0', 'rt-1'])
})

test('no answer (network, 5xx) is tried again and is not a dead login', async () => {
  const dir = tempDir(), p = provider({ now: Date.now })
  let failures = 2
  const waits: number[] = []
  const r = createRefresher({ dir, sleep: async (ms) => void waits.push(ms), request: async (token) => {
    if (failures-- > 0) return failures === 1 ? Promise.reject(new Error('ECONNRESET')) : new RefreshFailure('token endpoint returned 503: busy', false)
    return p.answer(token)
  } })
  expect(await r.refresh('rt-0')).toMatchObject({ refresh: 'rt-1' })
  expect(waits).toEqual([1_500, 5_000])
  expect(files(dir, 'dead')).toEqual([])
  // Three in a row: reported as not answering, the login is not marked dead and is tried again next time.
  const down = createRefresher({ dir: tempDir(), sleep: async () => undefined, request: async () => new RefreshFailure('token request failed', false) })
  const failed = await down.refresh('rt-x')
  expect(failed).toBeInstanceOf(RefreshFailure)
  expect((failed as RefreshFailure).definite).toBe(false)
})

test('a finished token is asked about once, then hourly three times, then daily: never on every round', async () => {
  const dir = tempDir(), clock = { t: 1_000_000 }, p = provider({ now: () => clock.t })
  const r = createRefresher({ dir, now: () => clock.t, request: async (token) => p.answer(token) })
  const dead = await r.refresh('rt-gone')
  expect(dead).toMatchObject({ definite: true, message: expect.stringContaining('invalid_grant') })
  for (let i = 0; i < 10; i++) { clock.t += 4 * 60_000; expect(await r.refresh('rt-gone')).toMatchObject({ definite: true }) }
  expect(p.calls).toHaveLength(1)
  clock.t += HOUR; await r.refresh('rt-gone')
  clock.t += HOUR + 1; await r.refresh('rt-gone')
  expect(p.calls).toHaveLength(3)
  clock.t += HOUR + 1; await r.refresh('rt-gone')
  expect(p.calls).toHaveLength(4)
  clock.t += 2 * HOUR; await r.refresh('rt-gone')
  expect(p.calls).toHaveLength(4)
  clock.t += 23 * HOUR; await r.refresh('rt-gone')
  expect(p.calls).toHaveLength(5)
})

test('the request on the wire is the one the provider already accepts, and its answers are read as before', async () => {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: unknown }> = []
  const replies: Array<{ status: number; body: string }> = [
    { status: 200, body: JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 28_800 }) },
    { status: 200, body: JSON.stringify({ access_token: 'at-same', expires_in: 28_800 }) },
    { status: 400, body: '{"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}' },
    { status: 429, body: 'slow down' },
  ]
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => { seen.push({ headers: req.headers, body: JSON.parse(raw) }); const reply = replies.shift()!; res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body) })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const request = requestRefreshAt(`http://127.0.0.1:${address.port}/v1/oauth/token`)
  try {
    const before = Date.now()
    const ok = await request('rt-old', AbortSignal.timeout(5_000))
    expect(ok).toMatchObject({ access: 'at-new', refresh: 'rt-new' })
    expect((ok as Tokens).expires).toBeGreaterThanOrEqual(before + 28_800_000)
    expect(seen[0]!.body).toEqual({ grant_type: 'refresh_token', client_id: expect.stringMatching(/^[0-9a-f-]{36}$/), refresh_token: 'rt-old' })
    expect(seen[0]!.headers).toMatchObject({ accept: 'application/json', 'content-type': 'application/json', 'user-agent': expect.stringMatching(/^claude-cli\//) })
    // No new refresh token in the answer: the old one stays in use.
    expect(await request('rt-old', AbortSignal.timeout(5_000))).toMatchObject({ access: 'at-same', refresh: 'rt-old' })
    expect(await request('rt-old', AbortSignal.timeout(5_000))).toMatchObject({ definite: true, message: 'token endpoint returned 400: {"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}' })
    expect(await request('rt-old', AbortSignal.timeout(5_000))).toMatchObject({ definite: false, message: 'token endpoint returned 429: slow down' })
  } finally {
    server.close()
  }
  // Nothing listening: no answer, not a verdict.
  expect(await request('rt-old', AbortSignal.timeout(2_000))).toMatchObject({ definite: false, message: 'token request failed' })
})
