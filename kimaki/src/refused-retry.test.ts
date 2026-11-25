import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { REST, Routes } from 'discord.js'
import { expect, test } from 'vitest'

import { retryRefused } from './refused-retry.ts'
import { freePort } from './test/harness.ts'

test('a write sent while the server restarts arrives once it is back', async () => {
  const port = await freePort()
  const received: string[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push(`${req.method} ${req.url} ${Buffer.concat(chunks).toString()}`)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: '1' }))
    })
  })
  const rest = new REST({ api: `http://127.0.0.1:${port}/api`, version: '10', makeRequest: retryRefused() }).setToken('fixture')
  const sent = rest.post(Routes.channelMessages('42'), { body: { content: 'after restart' } })
  await sleep(700) // refused at least twice
  server.listen(port, '127.0.0.1')
  try {
    expect(await sent).toEqual({ id: '1' })
    expect(received).toEqual(['POST /api/v10/channels/42/messages {"content":"after restart"}'])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('other failures are not retried, and a timeout still ends the request', async () => {
  let calls = 0
  const failing = retryRefused(async () => {
    calls++
    throw Object.assign(new Error('reset'), { code: 'ECONNRESET' })
  })
  await expect(failing('http://127.0.0.1/', {})).rejects.toThrow('reset')
  expect(calls).toBe(1)

  const refusedForever = retryRefused(async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
  })
  await expect(refusedForever('http://127.0.0.1/', { signal: AbortSignal.timeout(600) })).rejects.toThrow('fetch failed')
})
