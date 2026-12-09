// Fork: the Dashboard terminal, bot side (terminal.ts), against a stand-in hub relay. The PTY is a plain child
// process here (node-pty ships beside the package, not in the repo), which is enough for the shell hook and the timers.
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

import { cleanEnvironment, createTerminal, type SpawnPty } from './terminal.ts'

const fakePty: SpawnPty = (file, args, { cwd, env }) => {
  const child = spawn(file, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const data: Array<(d: string) => void> = []
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => data.forEach((f) => f(chunk.toString('utf8'))))
  return {
    pid: child.pid!,
    write: (d) => void child.stdin.write(d),
    resize: () => undefined,
    kill: (signal) => void child.kill((signal as NodeJS.Signals) ?? 'SIGTERM'),
    onData: (f) => void data.push(f),
    onExit: (f) => void child.on('exit', (code) => f({ exitCode: code ?? 0 })),
  }
}

const switchPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'term-switch-')), 'terminal.json')
process.env['KIMAKI_TERMINAL_SWITCH'] = switchPath
process.env['SHELL'] = '/bin/bash'

let server: WebSocketServer
type Relay = { ws: WebSocket; auth: string; url: string; out: Map<number, string>; events: Array<{ t: string; d: Record<string, unknown> }> }
const relays: Relay[] = []
beforeAll(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => server.on('listening', resolve))
  server.on('connection', (ws, req) => {
    const entry: Relay = { ws, auth: String(req.headers.authorization), url: req.url ?? '', out: new Map(), events: [] }
    relays.push(entry)
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (binary) {
        const n = data.readUInt32BE(0)
        entry.out.set(n, (entry.out.get(n) ?? '') + data.subarray(4).toString('utf8'))
      } else entry.events.push(JSON.parse(String(data)))
    })
  })
})
afterAll(() => server.close())

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}
const fakeBot = () => ({ hubGateway: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'machine', dataDir: os.tmpdir(), discord: new EventEmitter() })
const send = (relay: Relay, t: string, d: Record<string, unknown>) => relay.ws.send(JSON.stringify({ t, d }))
const keys = (relay: Relay, n: number, text: string) => {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(n, 0)
  relay.ws.send(Buffer.concat([header, Buffer.from(text)]))
}
const ended = (relay: Relay, n: number) => relay.events.find((e) => e.t === 'TERMINAL_END' && e.d['session'] === n)

test('the environment is built from scratch: nothing of the bot\'s', () => {
  process.env['KIMAKI_BOT_TOKEN'] = 'should-not-leak'
  const env = cleanEnvironment()
  expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'])
})

test('the relay opens on the dispatch; switch off refuses a session; on: lines reported, a password not, idle ends it', async () => {
  const bot = fakeBot()
  const terminal = createTerminal({ spawnPty: fakePty, idleMs: 4_000, scope: () => false })
  const stop = terminal.start(bot as never)
  try {
    bot.discord.emit('raw', { t: 'TERMINAL_RELAY', d: {} })
    await until(() => relays.length === 1)
    const relay = relays[0]!
    expect(relay).toMatchObject({ url: '/hub/terminal/relay', auth: 'Bot machine' })
    await new Promise((r) => setTimeout(r, 200))
    send(relay, 'TERMINAL_OPEN', { session: 7, cols: 100, rows: 30 })
    await until(() => !!ended(relay, 7))
    expect(ended(relay, 7)).toEqual({ t: 'TERMINAL_END', d: { session: 7, error: 'machine_off' } })

    fs.writeFileSync(switchPath, '{"enabled":true}')
    process.env['KIMAKI_BOT_TOKEN'] = 'should-not-leak'
    send(relay, 'TERMINAL_OPEN', { session: 8, cols: 100, rows: 30 })
    await until(() => relay.events.some((e) => e.t === 'TERMINAL_READY' && e.d['session'] === 8))
    expect(terminal.liveSessions()).toEqual([8])
    await new Promise((r) => setTimeout(r, 500))
    keys(relay, 8, 'echo "hello-$((40+2)) [$KIMAKI_BOT_TOKEN]"\n')
    await until(() => (relay.out.get(8) ?? '').includes('hello-42 []'))
    keys(relay, 8, 'read -s pw\n')
    await new Promise((r) => setTimeout(r, 300))
    keys(relay, 8, 'hunter2-secret\n')
    keys(relay, 8, 'echo done-$pw | wc -c\n')
    await until(() => relay.events.filter((e) => e.t === 'TERMINAL_COMMAND').length >= 3)
    expect(relay.events.filter((e) => e.t === 'TERMINAL_COMMAND').map((e) => e.d)).toEqual([
      { session: 8, line: 'echo "hello-$((40+2)) [$KIMAKI_BOT_TOKEN]"' }, { session: 8, line: 'read -s pw' }, { session: 8, line: 'echo done-$pw | wc -c' },
    ])
    expect(JSON.stringify(relay.events)).not.toContain('hunter2')
    // No keystroke for the idle time: it ends by itself.
    await until(() => !!ended(relay, 8), 8_000)
    expect(ended(relay, 8)!.d).toEqual({ session: 8, error: 'idle' })
    expect(terminal.liveSessions()).toEqual([])
  } finally {
    stop()
    fs.rmSync(switchPath, { force: true })
  }
}, 30_000)

test('a second session ends the first; the hub ends one; the switch going off ends one; stopping the bot ends one', async () => {
  fs.writeFileSync(switchPath, '{"enabled":true}')
  const bot = fakeBot()
  const switched: number[] = []
  const terminal = createTerminal({ spawnPty: fakePty, scope: () => false })
  const stop = terminal.start(bot as never, { onSwitch: () => switched.push(Date.now()) })
  const before = relays.length
  try {
    bot.discord.emit('raw', { t: 'TERMINAL_RELAY', d: {} })
    await until(() => relays.length === before + 1)
    const relay = relays.at(-1)!
    await new Promise((r) => setTimeout(r, 200))
    send(relay, 'TERMINAL_OPEN', { session: 1, cols: 80, rows: 24 })
    await until(() => terminal.liveSessions().includes(1))
    send(relay, 'TERMINAL_OPEN', { session: 2, cols: 80, rows: 24 })
    await until(() => !!ended(relay, 1))
    expect(ended(relay, 1)!.d).toEqual({ session: 1, error: 'replaced' })
    send(relay, 'TERMINAL_END', { session: 2 })
    await until(() => terminal.liveSessions().length === 0)
    expect(ended(relay, 2)).toBeUndefined()
    send(relay, 'TERMINAL_OPEN', { session: 3, cols: 80, rows: 24 })
    await until(() => terminal.liveSessions().includes(3))
    fs.writeFileSync(switchPath, '{"enabled":false}')
    await until(() => !!ended(relay, 3), 10_000)
    expect(ended(relay, 3)!.d).toEqual({ session: 3, error: 'machine_off' })
    expect(switched.length).toBe(1)
    fs.writeFileSync(switchPath, '{"enabled":true}')
    send(relay, 'TERMINAL_OPEN', { session: 4, cols: 80, rows: 24 })
    await until(() => terminal.liveSessions().includes(4))
    stop()
    await until(() => !!ended(relay, 4))
    expect(ended(relay, 4)!.d).toEqual({ session: 4, error: 'restart' })
  } finally {
    stop()
    fs.rmSync(switchPath, { force: true })
  }
}, 40_000)
