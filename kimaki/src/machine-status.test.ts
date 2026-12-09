// Fork: CPU, memory, disk and the Kimaki log for the Dashboard (machine-status.ts), against a stand-in hub.
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

import { createMachineStatus, tailLog } from './machine-status.ts'

test('sampled only while the hub asks; the log tail is both bots\' logs by time, read only and masked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-'))
  const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-peer-'))
  const key = ['sk', 'ant', 'a'.repeat(32)].join('-')
  fs.writeFileSync(path.join(dir, 'kimaki.log'), [
    '2026-12-09T10:00:00.000Z LOG   [MAIN] first',
    '2026-12-09T10:00:02.000Z WARN  [EVENTS] retry',
    `2026-12-09T10:00:04.000Z ERROR [MAIN] token ${key}`,
    '    at cause chain line',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(peer, 'kimaki.log'), '2026-12-09T10:00:03.000Z INFO  [MAIN] discord side\n')
  const taken: Array<{ url: string; body: any }> = []
  let answer = '{"every_s":10}'
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      taken.push({ url: `${req.method} ${req.url}`, body: JSON.parse(body) })
      res.writeHead(200).end(req.url === '/hub/machines/stats' ? answer : '{}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const discord = new EventEmitter()
  const bot = { hubGateway: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 't', dataDir: dir, peerDataDirs: [peer], discord }
  const stop = createMachineStatus().start(bot as never)
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  try {
    await wait(300)
    expect(taken).toEqual([])
    discord.emit('raw', { t: 'MACHINE_STATS', d: { every_s: 1 } })
    await wait(2_300)
    const stats = taken.filter((t) => t.url === 'PUT /hub/machines/stats')
    expect(stats.length).toBeGreaterThanOrEqual(2)
    expect(stats[0]!.body).toMatchObject({ cpu: expect.any(Array), mem: { used: expect.any(Number), total: os.totalmem() }, disk: { total: expect.any(Number) } })
    expect(stats[0]!.body.cpu).toHaveLength(os.cpus().length)
    discord.emit('raw', { t: 'MACHINE_STATS', d: { every_s: 0 } })
    await wait(100)
    const count = taken.length
    await wait(1_500)
    expect(taken.length).toBe(count)
    // A stop the bot missed: the hub's answer says nobody watches, and it stops by itself.
    discord.emit('raw', { t: 'MACHINE_STATS', d: { every_s: 1 } })
    answer = '{"every_s":0}'
    await wait(1_300)
    const after = taken.length
    await wait(1_500)
    expect(taken.length).toBe(after)

    discord.emit('raw', { t: 'MACHINE_LOG', d: { request: 'r1', lines: 3 } })
    await wait(300)
    const lines = taken.find((t) => t.url === 'PUT /hub/machines/log/r1')!.body.lines
    expect(lines.map((l: any) => [l.level, l.text.split('\n')[0]])).toEqual([
      ['warn', '[Vocorum] [EVENTS] retry'],
      ['info', '[Discord] [MAIN] discord side'],
      ['error', expect.stringMatching(/^\[Vocorum\] \[MAIN\] token /)],
    ])
    expect(JSON.stringify(lines)).not.toContain(key)
    expect(lines[2].text).toContain('\n    at cause chain line')
    expect(lines[0].at).toBe(Date.parse('2026-12-09T10:00:02.000Z'))
    expect(await tailLog(path.join(dir, 'missing.log'), 5)).toEqual([])
  } finally {
    stop()
    server.close()
  }
})
