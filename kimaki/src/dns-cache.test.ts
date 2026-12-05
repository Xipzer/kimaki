// Fork: name lookups survive a resolver that stops answering, and do not pile up behind it.
import dns from 'node:dns'
import http from 'node:http'
import net from 'node:net'
import { expect, test } from 'vitest'

import { backupServers, createCachedLookup, installDnsCache, withBackup } from './dns-cache.ts'
import { neverLeft } from './effects.ts'

const A = [{ address: '203.0.113.7', family: 4 }]
const B = [{ address: '203.0.113.9', family: 4 }]

test('a fresh answer is reused; callers of one name share one lookup', async () => {
  const clock = { t: 1_000_000 }
  let calls = 0
  const gate = Promise.withResolvers<void>()
  const resolve = createCachedLookup({ now: () => clock.t, lookup: async () => { calls++; await gate.promise; return A } })
  const many = Array.from({ length: 50 }, () => resolve('discord.com'))
  gate.resolve()
  expect(new Set((await Promise.all(many)).map((r) => r[0]!.address))).toEqual(new Set(['203.0.113.7']))
  expect(calls).toBe(1)
  clock.t += 30_000
  expect(await resolve('Discord.com')).toBe(A)
  expect(calls).toBe(1)
  // Another family or another name is its own answer.
  await resolve('discord.com', { family: 6 })
  await resolve('gateway.discord.gg')
  expect(calls).toBe(3)
})

test('a resolver that stalls or fails: the last answer of the past day is used at once, and refreshed when it comes back', async () => {
  const clock = { t: 1_000_000 }
  const stale: string[] = []
  let mode: 'ok' | 'stall' | 'fail' = 'ok'
  let next = A
  const stalled: Array<() => void> = []
  const resolve = createCachedLookup({
    now: () => clock.t, patienceMs: 40, onStale: (host, why) => void stale.push(`${host}: ${why}`),
    lookup: () => mode === 'fail' ? Promise.reject(Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' })) : mode === 'stall' ? new Promise((settle) => stalled.push(() => settle(next))) : Promise.resolve(next),
  })
  expect(await resolve('discord.com')).toBe(A)
  clock.t += 5 * 60_000
  mode = 'stall'
  const started = Date.now()
  const during = await Promise.all(Array.from({ length: 65 }, () => resolve('discord.com')))
  expect(Date.now() - started).toBeLessThan(1_000)
  expect(during.every((r) => r === A)).toBe(true)
  // One lookup is out, not 65: the stall holds one worker thread, not all four.
  expect(stalled).toHaveLength(1)
  expect(stale[0]).toBe('discord.com: no answer in 40 ms')
  // The stalled lookup comes back with a new address: it becomes the answer.
  next = B
  stalled.splice(0).forEach((release) => release())
  await new Promise((r) => setTimeout(r, 5))
  expect(await resolve('discord.com')).toBe(B)

  clock.t += 5 * 60_000
  mode = 'fail'
  expect(await resolve('discord.com')).toBe(B)
  expect(stale.at(-1)).toContain('EAI_AGAIN')
  // Nothing to fall back on: a name never seen, or an answer older than a day, gets the resolver's error.
  await expect(resolve('never-seen.example')).rejects.toThrow('EAI_AGAIN')
  clock.t += 25 * 3_600_000
  await expect(resolve('discord.com')).rejects.toThrow('EAI_AGAIN')
})

test('installed, Node sockets and fetch go through it: a name is looked up once for many connections', async () => {
  // A name only this test's resolver knows: a connection to it works only through the replaced lookup.
  const NAME = 'kimaki-dns-cache.invalid'
  const original = dns.lookup
  let real = 0
  const fake = (hostname: string, options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
    if (hostname !== NAME) return (original as (...a: unknown[]) => unknown)(hostname, options, callback)
    real++
    setImmediate(() => callback(null, [{ address: '127.0.0.1', family: 4 }]))
    return {}
  }
  ;(dns as { lookup: unknown }).lookup = Object.assign(fake, { __promisify__: original.__promisify__ })
  const lines: string[] = []
  installDnsCache({ log: (line) => void lines.push(line) })
  const server = http.createServer((_req, res) => res.end('ok'))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  try {
    // A new connection each time, as after Discord closed an idle one.
    for (let i = 0; i < 5; i++) expect(await (await fetch(`http://${NAME}:${port}/`, { headers: { connection: 'close' } })).text()).toBe('ok')
    await new Promise<void>((settle, reject) => { const socket = net.connect({ host: NAME, port }, () => { socket.destroy(); settle() }); socket.on('error', reject) })
    // Six connections, one lookup.
    expect(real).toBe(1)
    expect(await new Promise((settle) => dns.lookup(NAME, (_e, address, family) => settle([address, family])))).toEqual(['127.0.0.1', 4])
    expect(await new Promise((settle) => dns.lookup(NAME, { all: true }, (_e, addresses) => settle(addresses)))).toEqual([{ address: '127.0.0.1', family: 4 }])
    // An address is not a name.
    expect(await new Promise((settle) => dns.lookup('127.0.0.1', (_e, address) => settle(address)))).toBe('127.0.0.1')
  } finally {
    server.close()
  }
  // A question asked another way (no hints) is its own answer, asked once.
  expect(real).toBe(2)
  expect(lines).toEqual([])
})

test('only a send that never left the machine is tried again', () => {
  expect(neverLeft(Object.assign(new Error('Connect Timeout Error (attempted address: discord.com:443, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' }))).toBe(true)
  expect(neverLeft(Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' }))).toBe(true)
  expect(neverLeft(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }))).toBe(true)
  // Discord answered, or the request may have arrived: sending again could post it twice.
  expect(neverLeft(Object.assign(new Error('Missing Permissions'), { code: 50013 as unknown as string }))).toBe(false)
  expect(neverLeft(new Error('other side closed'))).toBe(false)
  expect(neverLeft(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false)
})

test('a slow or failing machine resolver: a public name is answered by the backup resolver, a tailnet name is not', async () => {
  const A = [{ address: '162.159.137.232', family: 4 }]
  const B = [{ address: '1.2.3.4', family: 4 }]
  const asked: string[] = []
  const stall = () => new Promise<never>(() => undefined)
  const lookup = withBackup(async (host) => (host === 'ok.example.com' ? A : stall()), async (host) => { asked.push(host); return B }, { afterMs: 20 })
  expect(await lookup('ok.example.com', { all: true })).toEqual(A)
  expect(await lookup('discord.com', { all: true })).toEqual(B)
  // A machine resolver that fails outright: the backup at once.
  const failing = withBackup(async () => { throw Object.assign(new Error('EAI_AGAIN'), { code: 'EAI_AGAIN' }) }, async () => B, { afterMs: 10_000 })
  expect(await failing('cdn.discordapp.com', { all: true })).toEqual(B)
  // Tailnet and single-label names never leave the machine's resolver.
  const tailnet = withBackup(async () => A, async (host) => { asked.push(host); return B }, { afterMs: 1 })
  expect(await tailnet('printer.tail1234.ts.net', { all: true })).toEqual(A)
  expect(asked).toEqual(['discord.com'])
  // Both fail: the machine's error.
  const none = withBackup(async () => { throw new Error('EAI_AGAIN') }, async () => [], { afterMs: 1 })
  await expect(none('gone.example.com', { all: true })).rejects.toThrow()
  expect(backupServers(undefined)).toEqual(['1.1.1.1', '8.8.8.8'])
  expect(backupServers('9.9.9.9, nonsense')).toEqual(['9.9.9.9'])
  expect(backupServers('off')).toEqual([])
})
