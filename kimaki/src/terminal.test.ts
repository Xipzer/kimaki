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
const sockets: Array<{ ws: WebSocket; url: string; auth: string; token: string; text: string; events: Array<Record<string, unknown>> }> = []
beforeAll(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => server.on('listening', resolve))
  server.on('connection', (ws, req) => {
    const entry = { ws, url: req.url ?? '', auth: String(req.headers.authorization), token: String(req.headers['x-terminal-token']), text: '', events: [] as Array<Record<string, unknown>> }
    sockets.push(entry)
    ws.on('message', (data: Buffer, binary: boolean) => {
      if (binary) entry.text += data.toString('utf8')
      else entry.events.push(JSON.parse(String(data)))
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
const relay = (bot: ReturnType<typeof fakeBot>, session: string) => bot.discord.emit('raw', { t: 'TERMINAL_RELAY', d: { session, token: `tok-${session}`, cols: 100, rows: 30 } })

test('the environment is built from scratch: nothing of the bot\'s', () => {
  process.env['KIMAKI_BOT_TOKEN'] = 'should-not-leak'
  const env = cleanEnvironment()
  expect(Object.keys(env).sort()).toEqual(['HOME', 'LANG', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'])
})

test('switch off: the hub is told and nothing runs; on: a shell whose lines are reported, a password is not, and the idle timer ends it', async () => {
  const bot = fakeBot()
  const terminal = createTerminal({ spawnPty: fakePty, idleMs: 4_000, scope: () => false })
  const stop = terminal.start(bot as never)
  try {
    relay(bot, 'off1')
    await until(() => sockets.some((s) => s.url.includes('off1') && s.events.some((e) => e['type'] === 'ended')))
    const off = sockets.find((s) => s.url.includes('off1'))!
    expect(off.events).toEqual([{ type: 'ended', reason: 'switch' }])
    expect(terminal.liveSession()).toBeNull()

    fs.writeFileSync(switchPath, '{"enabled":true}')
    process.env['KIMAKI_BOT_TOKEN'] = 'should-not-leak'
    relay(bot, 'on1')
    await until(() => sockets.some((s) => s.url.includes('on1')))
    const on = sockets.find((s) => s.url.includes('on1'))!
    expect(on).toMatchObject({ url: '/hub/terminal/relay?session=on1', auth: 'Bot machine', token: 'tok-on1' })
    await until(() => terminal.liveSession() === 'on1')
    await new Promise((r) => setTimeout(r, 500))
    on.ws.send(Buffer.from('echo "hello-$((40+2)) [$KIMAKI_BOT_TOKEN]"\n'))
    await until(() => on.text.includes('hello-42 []'))
    on.ws.send(Buffer.from('read -s pw\n'))
    await new Promise((r) => setTimeout(r, 300))
    on.ws.send(Buffer.from('hunter2-secret\n'))
    on.ws.send(Buffer.from('echo done-$pw | wc -c\n'))
    await until(() => on.events.filter((e) => e['type'] === 'command').length >= 3)
    const lines = on.events.filter((e) => e['type'] === 'command').map((e) => e['line'])
    expect(lines).toEqual(['echo "hello-$((40+2)) [$KIMAKI_BOT_TOKEN]"', 'read -s pw', 'echo done-$pw | wc -c'])
    expect(JSON.stringify(on.events)).not.toContain('hunter2')
    // No keystroke for the idle time: it ends by itself.
    await until(() => on.events.some((e) => e['type'] === 'ended'), 8_000)
    expect(on.events.at(-1)).toEqual({ type: 'ended', reason: 'idle' })
    expect(terminal.liveSession()).toBeNull()
  } finally {
    stop()
    fs.rmSync(switchPath, { force: true })
  }
}, 30_000)

test('a second session ends the first; the switch going off ends a live one; stopping the bot ends it', async () => {
  fs.writeFileSync(switchPath, '{"enabled":true}')
  const bot = fakeBot()
  const terminal = createTerminal({ spawnPty: fakePty, scope: () => false })
  const stop = terminal.start(bot as never)
  try {
    relay(bot, 'a1')
    await until(() => terminal.liveSession() === 'a1' && sockets.some((s) => s.url.includes('a1')))
    await new Promise((r) => setTimeout(r, 200))
    relay(bot, 'b1')
    await until(() => terminal.liveSession() === 'b1')
    const a = sockets.find((s) => s.url.includes('a1'))!
    await until(() => a.events.some((e) => e['type'] === 'ended'))
    expect(a.events.at(-1)).toEqual({ type: 'ended', reason: 'replaced' })
    fs.writeFileSync(switchPath, '{"enabled":false}')
    const b = sockets.find((s) => s.url.includes('b1'))!
    await until(() => b.events.some((e) => e['type'] === 'ended'), 10_000)
    expect(b.events.at(-1)).toEqual({ type: 'ended', reason: 'switch' })
    fs.writeFileSync(switchPath, '{"enabled":true}')
    relay(bot, 'c1')
    await until(() => terminal.liveSession() === 'c1' && sockets.some((s) => s.url.includes('c1')))
    await new Promise((r) => setTimeout(r, 200))
  } finally {
    stop()
    fs.rmSync(switchPath, { force: true })
  }
  const c = sockets.find((s) => s.url.includes('c1'))!
  await until(() => c.events.some((e) => e['type'] === 'ended'))
  expect(c.events.at(-1)).toEqual({ type: 'ended', reason: 'restart' })
}, 30_000)
