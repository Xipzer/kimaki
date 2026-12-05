// Fork: the bot's half of the Workspace site relay, against a stand-in hub (Vocorum's own is on its way).
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { createSiteRelay, NAV_SCRIPT } from './workspace-relay.ts'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'))
let site: http.Server, hub: http.Server, hubSockets: WebSocketServer, other: http.Server
let sitePort = 0, otherPort = 0, auth = ''
let relayed: WebSocket
const frames: Array<{ t: string; d: any } | { stream: number; bytes: string }> = []
const relay = createSiteRelay({ idleMs: 60_000 })

const listen = async (server: http.Server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return (server.address() as { port: number }).port }
const bin = (stream: number, text: string) => { const head = Buffer.alloc(4); head.writeUInt32BE(stream); return Buffer.concat([head, Buffer.from(text)]) }
const waitFor = async <T>(check: () => T | undefined | null | false, ms = 5_000): Promise<T> => {
  const end = Date.now() + ms
  for (;;) { const v = check(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(frames).slice(0, 400)}`); await new Promise((r) => setTimeout(r, 20)) }
}
const ended = (stream: number) => waitFor(() => frames.find((f): f is { t: string; d: any } => 't' in f && f.t === 'SITE_END' && f.d.stream === stream))
const body = (stream: number) => frames.filter((f): f is { stream: number; bytes: string } => 'stream' in f && f.stream === stream).map((f) => f.bytes).join('')

beforeAll(async () => {
  site = http.createServer((req, res) => {
    if (req.method === 'POST') { let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => res.writeHead(200, { 'content-type': 'text/plain' }).end(`got ${raw}`)); return }
    res.writeHead(200, { 'content-type': 'text/html', connection: 'keep-alive' }).end(`<html><head><title>x</title></head><body>dev app ${req.url}</body></html>`)
  })
  new WebSocketServer({ server: site }).on('connection', (ws) => ws.on('message', (data) => ws.send(`echo ${data}`)))
  sitePort = await listen(site)
  other = http.createServer((_req, res) => res.end('secret'))
  otherPort = await listen(other)
  fs.writeFileSync(path.join(dataDir, 'workspace-sites.json'), JSON.stringify({ '123/shop': sitePort }))
  hub = http.createServer()
  hubSockets = new WebSocketServer({ server: hub, path: '/hub/workspace/relay' })
  hubSockets.on('connection', (ws, req) => {
    auth = String(req.headers.authorization)
    relayed = ws
    ws.on('message', (data: Buffer, binary) => frames.push(binary ? { stream: data.readUInt32BE(0), bytes: data.subarray(4).toString() } : JSON.parse(String(data))))
  })
  const hubPort = await listen(hub)
  const handlers: Array<(packet: unknown) => void> = []
  const bot = {
    dataDir, peerDataDirs: [], token: 'machine:secret', hubGateway: `http://127.0.0.1:${hubPort}`, opencode: { endpoint: null },
    discord: { on: (_: string, h: (p: unknown) => void) => handlers.push(h), off: () => undefined },
  }
  relay.start(bot as never)
  // The hub asks for the relay.
  handlers.forEach((h) => h({ t: 'SITE_RELAY', d: {} }))
  await waitFor(() => relayed)
})

afterAll(() => {
  relayed?.close(); hubSockets?.close(); hub?.close(); site?.close(); other?.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a request reaches the published site and comes back; body both ways; nav script only when asked', async () => {
  expect(auth).toBe('Bot machine:secret')
  relayed.send(JSON.stringify({ t: 'SITE_OPEN', d: { stream: 1, port: sitePort, method: 'GET', path: '/shop?x=1', headers: { accept: 'text/html' } } }))
  relayed.send(JSON.stringify({ t: 'SITE_END', d: { stream: 1 } }))
  expect((await ended(1)).d).toEqual({ stream: 1 })
  expect(frames.find((f) => 't' in f && f.t === 'SITE_HEAD' && f.d.stream === 1)).toMatchObject({ d: { status: 200, headers: { 'content-type': 'text/html' } } })
  expect((frames.find((f) => 't' in f && f.t === 'SITE_HEAD' && f.d.stream === 1) as any).d.headers.connection).toBeUndefined()
  expect(body(1)).toBe('<html><head><title>x</title></head><body>dev app /shop?x=1</body></html>')

  relayed.send(JSON.stringify({ t: 'SITE_OPEN', d: { stream: 3, port: sitePort, method: 'POST', path: '/api', headers: { 'content-type': 'text/plain', 'content-length': '5' } } }))
  relayed.send(bin(3, 'pears'))
  relayed.send(JSON.stringify({ t: 'SITE_END', d: { stream: 3 } }))
  await ended(3)
  expect(body(3)).toBe('got pears')

  relayed.send(JSON.stringify({ t: 'SITE_OPEN', d: { stream: 5, port: sitePort, method: 'GET', path: '/', headers: {}, inject: 'nav' } }))
  relayed.send(JSON.stringify({ t: 'SITE_END', d: { stream: 5 } }))
  await ended(5)
  expect(body(5)).toBe(`<html><head>${NAV_SCRIPT}<title>x</title></head><body>dev app /</body></html>`)
  expect((frames.find((f) => 't' in f && f.t === 'SITE_HEAD' && f.d.stream === 5) as any).d.headers['content-length']).toBe(String(Buffer.byteLength(body(5))))
})

test('a port it did not publish is refused without a connection; a stopped site is refused', async () => {
  relayed.send(JSON.stringify({ t: 'SITE_OPEN', d: { stream: 7, port: otherPort, method: 'GET', path: '/', headers: {} } }))
  expect((await ended(7)).d).toEqual({ stream: 7, error: 'refused' })
  expect(body(7)).toBe('')
  const stopped = sitePort
  fs.writeFileSync(path.join(dataDir, 'workspace-sites.json'), JSON.stringify({ '123/shop': sitePort, '123/gone': 1 }))
  relayed.send(JSON.stringify({ t: 'SITE_OPEN', d: { stream: 9, port: 1, method: 'GET', path: '/', headers: {} } }))
  relayed.send(JSON.stringify({ t: 'SITE_END', d: { stream: 9 } }))
  expect((await ended(9)).d).toEqual({ stream: 9, error: 'refused' })
  expect(stopped).toBe(sitePort)
})

test('a WebSocket passes through both ways', async () => {
  relayed.send(JSON.stringify({ t: 'SITE_UPGRADE', d: { stream: 11, port: sitePort, method: 'GET', path: '/hmr', headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } } }))
  await waitFor(() => frames.find((f) => 't' in f && f.t === 'SITE_HEAD' && f.d.stream === 11 && f.d.status === 101))
  // A client text frame "hi", masked, as a browser sends it.
  const mask = Buffer.from([1, 2, 3, 4])
  const payload = Buffer.from('hi').map((b, i) => b ^ mask[i % 4]!)
  const head = Buffer.alloc(4); head.writeUInt32BE(11)
  relayed.send(Buffer.concat([head, Buffer.from([0x81, 0x80 | 2]), mask, Buffer.from(payload)]))
  await waitFor(() => body(11).includes('echo hi'))
  relayed.send(JSON.stringify({ t: 'SITE_END', d: { stream: 11 } }))
  await ended(11)
})
