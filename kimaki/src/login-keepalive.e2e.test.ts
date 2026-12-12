// Fork: saved Claude logins are renewed in the background by the kimaki-anthropic plugin inside a real
// OpenCode, and a refresh whose answer OpenCode drops or never stores does not cost the login.
// The provider is a stand-in on this machine with single-use refresh tokens, like the real one.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { startOpencodeTestServer, type OpencodeTestServer } from './test/harness.ts'

const HOUR = 3_600_000
const valid = new Set<string>()
const calls: string[] = []
let serial = 0
// How long the stand-in takes to answer the next request for a token (ms), by token.
const delay = new Map<string, number>()
const provider = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', async () => {
    const token = String(JSON.parse(raw).refresh_token)
    calls.push(token)
    const wait = delay.get(token) ?? 0
    delay.delete(token)
    const known = valid.has(token)
    if (known) { valid.delete(token); serial++; valid.add(`${token.split('#')[0]}#${serial}`) }
    const next = `${token.split('#')[0]}#${serial}`
    if (wait) await sleep(wait)
    if (!known) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: `access-of-${next}`, refresh_token: next, expires_in: 8 * 3600 }))
  })
})

let server: OpencodeTestServer
const saved = async () => Object.fromEntries((await (await server.client()).credential.list()).filter((c) => c.integrationID === 'anthropic').map((c) => [c.label, c.value.type === 'oauth' ? { refresh: c.value.refresh, access: c.value.access, left: c.value.expires - Date.now() } : null]))
const add = async (label: string, refresh: string, expires: number) => {
  valid.add(refresh)
  await (await server.client()).credential.create({ integrationID: 'anthropic', label, value: { type: 'oauth', methodID: 'claude-pro-max', refresh, access: `access-of-${refresh}`, expires }, activate: false })
}
const until = async <T>(label: string, check: () => Promise<T | null | false | undefined>, ms = 30_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) { const value = await check(); if (value) return value }
  throw new Error(`Timed out waiting for ${label}`)
}

beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
  process.env['KIMAKI_ANTHROPIC_TOKEN_URL'] = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1/oauth/token`
  process.env['KIMAKI_KEEPALIVE_FIRST_MS'] = '1500'
  process.env['KIMAKI_KEEPALIVE_EVERY_MS'] = '2000'
  server = await startOpencodeTestServer({ plugins: [path.resolve('dist/plugin/anthropic')] })
  // The service loads folder plugins lazily. Activate the deployed entrypoint
  // just as the bot does, before creating the logins its own timer must renew.
  const client = await server.client()
  const location = { directory: server.projectDirectory }
  await until('login plugin activation', async () => {
    await client.integration.list({ location })
    return client.rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location, input: {} }).catch(() => null)
  })
}, 90_000)

afterAll(async () => {
  for (const name of ['KIMAKI_ANTHROPIC_TOKEN_URL', 'KIMAKI_KEEPALIVE_FIRST_MS', 'KIMAKI_KEEPALIVE_EVERY_MS']) delete process.env[name]
  await server?.stop()
  provider.close()
})

test('idle saved logins are renewed before they lapse; a valid one is left alone; a finished one is asked about once', async () => {
  await add('due', 'due#0', Date.now() + 2 * 60_000) // inside OpenCode's last five minutes
  await add('fresh', 'fresh#0', Date.now() + 6 * HOUR)
  await add('lapsed', 'lapsed#0', Date.now() - 40 * HOUR)
  await add('finished', 'finished#0', Date.now() - HOUR)
  valid.delete('finished#0')
  const logins = await until('the due and lapsed logins renewed', async () => { const s = await saved(); return s['due']?.refresh !== 'due#0' && s['lapsed']?.refresh !== 'lapsed#0' ? s : null })
  expect(logins['due']).toMatchObject({ refresh: expect.stringMatching(/^due#\d+$/), access: expect.stringMatching(/^access-of-due#\d+$/) })
  expect(logins['due']!.left).toBeGreaterThan(7 * HOUR)
  expect(logins['lapsed']!.left).toBeGreaterThan(7 * HOUR)
  // A login with hours left is never touched, and nobody else's token is ever sent.
  expect(logins['fresh']).toMatchObject({ refresh: 'fresh#0', access: 'access-of-fresh#0' })
  await sleep(7_000) // three more rounds
  expect(calls.filter((t) => t === 'fresh#0')).toEqual([])
  expect(calls.filter((t) => t === 'due#0')).toHaveLength(1)
  expect(calls.filter((t) => t === 'lapsed#0')).toHaveLength(1)
  expect(calls.filter((t) => t === 'finished#0')).toHaveLength(1)
  expect((await saved())['finished']).toMatchObject({ refresh: 'finished#0' })
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(server.dbFile), 'kimaki-anthropic', 'logins.json'), 'utf8'))
  expect(Object.fromEntries(state.logins.map((l: { label: string; state: string }) => [l.label, l.state]))).toMatchObject({ due: 'ok', fresh: 'ok', lapsed: 'ok', finished: 'dead' })
  expect(JSON.stringify(state)).not.toMatch(/#\d/)
}, 60_000)

test('an answer that comes after OpenCode gave up (30 s) is kept: the login is renewed, the provider asked once', async () => {
  delay.set('slow#0', 34_000)
  await add('slow', 'slow#0', Date.now() - HOUR)
  const login = await until('the slow login renewed', async () => { const s = await saved(); return s['slow']?.refresh !== 'slow#0' ? s['slow'] : null }, 70_000)
  expect(login).toMatchObject({ refresh: expect.stringMatching(/^slow#\d+$/) })
  expect(valid.has(login!.refresh)).toBe(true)
  expect(calls.filter((t) => t === 'slow#0')).toHaveLength(1)
}, 90_000)

test('OpenCode is stopped while the answer is on its way: the bot\'s call starts the rounds again and the login is settled, not retried in a loop', async () => {
  delay.set('cut#0', 3_000)
  await add('cut', 'cut#0', Date.now() - HOUR)
  await until('the request reached the provider', async () => calls.includes('cut#0'))
  await server.kill() // the answer may never reach OpenCode
  await server.start()
  // Nothing uses a folder after the restart, so OpenCode has not loaded the plugin: the bot's call does.
  const call = async () => (await (await server.client()).rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location: { directory: server.projectDirectory }, input: {} })).output as { logins: Array<{ label: string; state: string; error?: string }>; ran: boolean }
  const settled = await until('the login settled', async () => { const login = (await call().catch(() => null))?.logins.find((l) => l.label === 'cut'); return login && login.state !== 'unreachable' ? login : null }, 40_000)
  const login = (await saved())['cut']!
  if (settled.state === 'ok') {
    // OpenCode finished the request while stopping, or the answer was already on disk: the login holds the provider's current token.
    expect(valid.has(login.refresh)).toBe(true)
  } else {
    // The provider replaced the token and the answer died with the process: the one loss nothing local can
    // undo. It is reported as finished and the log says a refresh was cut off.
    expect(settled).toMatchObject({ state: 'dead', error: expect.stringContaining('invalid_grant') })
    expect(fs.readFileSync(path.join(path.dirname(server.dbFile), 'kimaki-anthropic', 'refresh.log'), 'utf8')).toContain('was cut off before its answer was saved')
  }
  await sleep(7_000) // three more rounds
  expect(calls.filter((t) => t === 'cut#0').length).toBeLessThanOrEqual(2)
  // Every other login came through the restart with the provider's current token.
  for (const [label, value] of Object.entries(await saved())) if (label !== 'cut' && label !== 'finished') expect(valid.has(value!.refresh), label).toBe(true)
  expect(fs.readFileSync(path.join(path.dirname(server.dbFile), 'kimaki-anthropic', 'refresh.log'), 'utf8')).not.toMatch(/#\d/)
}, 90_000)
