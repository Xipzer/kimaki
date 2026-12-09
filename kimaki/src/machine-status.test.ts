// Fork: CPU, memory, disk and the log tail for the Dashboard (machine-status.ts), against a stand-in hub.
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

import { createMachineStatus, tailLog } from './machine-status.ts'

test('sampled only while the hub asks, and stopped when it stops asking; the log tail is read only and masked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-'))
  const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-peer-'))
  const key = ['sk', 'ant', 'a'.repeat(32)].join('-')
  fs.writeFileSync(path.join(dir, 'kimaki.log'), ['first', 'second', `token ${key}`, 'last', ''].join('\n'))
  fs.writeFileSync(path.join(peer, 'kimaki.log'), 'discord side\n')
  const taken: Array<{ url: string; body: any }> = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      taken.push({ url: `${req.method} ${req.url}`, body: JSON.parse(body) })
      res.writeHead(200).end('{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const discord = new EventEmitter()
  const bot = { hubGateway: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 't', dataDir: dir, peerDataDirs: [peer], discord }
  const stop = createMachineStatus({ sampleMs: 200, holdMs: 700 }).start(bot as never)
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  try {
    await wait(400)
    expect(taken).toEqual([])
    discord.emit('raw', { t: 'MACHINE_METRICS', d: { on: true } })
    await wait(500)
    const metrics = taken.filter((t) => t.url === 'PUT /hub/machine/metrics')
    expect(metrics.length).toBeGreaterThanOrEqual(2)
    expect(metrics[1]!.body).toMatchObject({ cpu: expect.any(Number), memory: { used: expect.any(Number), total: os.totalmem() }, disk: { total: expect.any(Number) } })
    // Not asked again: it stops by itself after the hold.
    await wait(900)
    const count = taken.length
    await wait(500)
    expect(taken.length).toBe(count)

    discord.emit('raw', { t: 'KIMAKI_LOG', d: { request: 'r1', lines: 3 } })
    discord.emit('raw', { t: 'KIMAKI_LOG', d: { request: 'r2', lines: 5, bot: 'discord' } })
    await wait(300)
    const logs = Object.fromEntries(taken.filter((t) => t.url.startsWith('PUT /hub/machine/log/')).map((t) => [t.url, t.body.lines]))
    expect(logs['PUT /hub/machine/log/r1']).toEqual(['second', expect.not.stringContaining(key), 'last'])
    expect(logs['PUT /hub/machine/log/r2']).toEqual(['discord side'])
    expect(await tailLog(path.join(dir, 'missing.log'), 5)).toEqual([])
  } finally {
    stop()
    server.close()
  }
})
