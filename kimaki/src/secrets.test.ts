// Fork (Vocorum secrets vault): values from the hub, masked everywhere they could leave.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { Bot } from './bot.ts'
import { createStreamMasker, maskBody, maskSecrets, rememberSecret, secretMap } from './secret-mask.ts'
import { secretNames, secretsInstructions, useSecrets } from './secrets.ts'

const exec = promisify(execFile)
const VALUE = 'ghp_S3cr3tValue"with\\quote'
const uses: Array<{ name: string; thread: string; auth: string | undefined }> = []
let hub: http.Server
let hubUrl = ''

beforeAll(async () => {
  hub = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && req.url?.startsWith('/hub/secrets?thread=')) return res.end(JSON.stringify({ names: ['GITHUB_TOKEN', 'NPM_TOKEN'] }))
      if (req.method === 'POST' && req.url === '/hub/secrets/use') {
        const { name, thread } = JSON.parse(body) as { name: string; thread: string }
        uses.push({ name, thread, auth: req.headers.authorization })
        if (name !== 'GITHUB_TOKEN') {
          res.statusCode = 404
          return res.end(JSON.stringify({ error: `${name} is not shared with this machine` }))
        }
        return res.end(JSON.stringify({ name, value: VALUE }))
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  hubUrl = `http://127.0.0.1:${(hub.address() as { port: number }).port}`
})
afterAll(() => new Promise<void>((resolve) => hub.close(() => resolve())))

const hubBot = () => ({ hubGateway: hubUrl, token: 'app:secret-token', peerDataDirs: [] }) as unknown as Bot

test('the hub-side bot fetches a value with its token for the thread; a refused name carries the hub reason, not the body', async () => {
  const used = await useSecrets(hubBot(), { names: ['GITHUB_TOKEN'], threadId: '1500' })
  expect(used).toEqual({ values: { GITHUB_TOKEN: VALUE } })
  expect(uses.at(-1)).toEqual({ name: 'GITHUB_TOKEN', thread: '1500', auth: 'Bot app:secret-token' })
  const refused = await useSecrets(hubBot(), { names: ['NPM_TOKEN'], threadId: '1500' })
  expect(refused instanceof Error && refused.message).toBe('Secret NPM_TOKEN is not available in this thread: NPM_TOKEN is not shared with this machine')
  expect(await secretNames(hubBot(), '1500')).toEqual(['GITHUB_TOKEN', 'NPM_TOKEN'])
  expect(secretsInstructions(['GITHUB_TOKEN'])).toContain('`kimaki secret run NAME [NAME...] -- <command>`')
})

test('a fetched value is masked in text, JSON bodies, forms and streams split mid-value', () => {
  rememberSecret('GITHUB_TOKEN', VALUE)
  expect(maskSecrets(`token is ${VALUE}.`)).toBe('token is [secret: GITHUB_TOKEN].')
  expect(maskBody(JSON.stringify({ content: `x ${VALUE}` }))).toBe('{"content":"x [secret: GITHUB_TOKEN]"}')
  const form = new FormData()
  form.append('payload_json', JSON.stringify({ content: VALUE }))
  expect((maskBody(form) as FormData).get('payload_json')).toBe('{"content":"[secret: GITHUB_TOKEN]"}')
  const masker = createStreamMasker(secretMap({ GITHUB_TOKEN: VALUE }))
  const out = [masker.push(`a ${VALUE.slice(0, 7)}`), masker.push(`${VALUE.slice(7)} b\n`), masker.end()].join('')
  expect(out).toBe('a [secret: GITHUB_TOKEN] b\n')
})

test('kimaki secret run: the value is in the command environment only, and masked in its stdout and stderr', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimaki-secret-'))
  const bot = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== 'Bearer lock-token-1' || req.url !== '/kimaki/secret.use') {
        res.statusCode = 401
        return res.end('{"error":"no"}')
      }
      const input = JSON.parse(body) as { names: string[]; sessionId: string }
      expect(input).toEqual({ names: ['GITHUB_TOKEN'], sessionId: 'ses_agent' })
      res.end(JSON.stringify({ values: { GITHUB_TOKEN: VALUE } }))
    })
  })
  await new Promise<void>((resolve) => bot.listen(0, '127.0.0.1', resolve))
  fs.writeFileSync(path.join(dataDir, 'lock-token'), 'lock-token-1')
  fs.writeFileSync(path.join(dataDir, 'lock-port'), String((bot.address() as { port: number }).port))
  try {
    const run = await exec(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'secret', 'run', 'GITHUB_TOKEN', '--data-dir', dataDir, '--',
      'sh', '-c', 'echo "out $GITHUB_TOKEN"; echo "err $GITHUB_TOKEN" >&2; [ ${#GITHUB_TOKEN} -gt 10 ] && echo set'], {
      env: { ...process.env, OPENCODE_SESSION_ID: 'ses_agent', GITHUB_TOKEN: '' },
    })
    expect(run.stdout).toBe('out [secret: GITHUB_TOKEN]\nset\n')
    expect(run.stderr).toBe('err [secret: GITHUB_TOKEN]\n')
  } finally {
    await new Promise<void>((resolve) => bot.close(() => resolve()))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}, 30_000)

test('two bots without a hub do not ask each other in circles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimaki-secret-peer-'))
  const asked: Array<Record<string, unknown>> = []
  const peer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      asked.push({ url: req.url, ...JSON.parse(body) })
      res.setHeader('content-type', 'application/json')
      // The peer has no hub either: asked as forwarded, it answers at once.
      res.end(JSON.stringify(req.url === '/kimaki/secret.names' ? { data: { names: [] } } : { error: 'No Vocorum hub on this machine: secrets come from the hub vault' }))
    })
  })
  await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', resolve))
  fs.writeFileSync(path.join(dir, 'lock-token'), 't')
  fs.writeFileSync(path.join(dir, 'lock-port'), String((peer.address() as { port: number }).port))
  const noHub = { hubGateway: null, token: 'x', peerDataDirs: [dir] } as unknown as Bot
  try {
    expect(await secretNames(noHub, '1600')).toEqual([])
    expect(asked).toEqual([{ url: '/kimaki/secret.names', threadId: '1600', forwarded: true }])
    // Asked as forwarded itself, a bot without a hub asks no one.
    expect(await secretNames(noHub, '1601', { forwarded: true })).toEqual([])
    const refused = await useSecrets(noHub, { names: ['GITHUB_TOKEN'], threadId: '1601', forwarded: true })
    expect(refused instanceof Error && refused.message).toContain('No Vocorum hub on this machine')
    expect(asked).toHaveLength(1)
  } finally {
    await new Promise<void>((resolve) => peer.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
