// Fork: the bot tells the person once, in a thread, when a saved login can no longer renew, and its
// keepalive call does not wait a whole round when the plugin was not loaded yet.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { startLoginKeepalive } from './login-keepalive.ts'
import type { BotHandle } from './main.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

// A token service that has ended every login it is asked about.
const provider = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => res.writeHead(400, { 'content-type': 'application/json' }).end('{"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}'))
})
const ENV = ['KIMAKI_ANTHROPIC_TOKEN_URL', 'KIMAKI_KEEPALIVE_FIRST_MS', 'KIMAKI_KEEPALIVE_EVERY_MS', 'KIMAKI_LOGIN_ALERT_CHANNEL', 'KIMAKI_LOGIN_ALERT_USER']
const dataDir = tempDataDir()
let server: OpencodeTestServer, twin: TestTwin, bot: BotHandle, stop: (() => void) | undefined

beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
  process.env['KIMAKI_ANTHROPIC_TOKEN_URL'] = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1/oauth/token`
  // The plugin's own timer stays out of the way: the bot's call is what is tested.
  process.env['KIMAKI_KEEPALIVE_FIRST_MS'] = '3600000'
  process.env['KIMAKI_KEEPALIVE_EVERY_MS'] = '2000'
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ plugins: [path.resolve('src/plugin/anthropic')] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  process.env['KIMAKI_LOGIN_ALERT_CHANNEL'] = twin.channelId
  process.env['KIMAKI_LOGIN_ALERT_USER'] = TEST_USER_ID
  bot = await startTestBot({ dataDir, twin, server })
}, 90_000)

afterAll(async () => {
  stop?.()
  for (const name of ENV) delete process.env[name]
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  provider.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('a login that can no longer renew is reported once, in its own thread, and remembered across rounds', async () => {
  await (await server.client()).credential.create({ integrationID: 'anthropic', label: 'work', value: { type: 'oauth', methodID: 'claude-pro-max', refresh: 'gone', access: 'old', expires: Date.now() - 3_600_000 }, activate: false })
  const threads = async () => (await twin.discord.channel(twin.channelId).getThreads()).filter((thread) => (thread.name ?? '').includes('can no longer renew'))
  // The first call of the bot's folder finds no RPC yet (the plugin loads a moment later): the retry gets it.
  // No second round within the test's wait: only the retry can deliver it.
  stop = startLoginKeepalive(bot, { firstMs: 100, everyMs: 600_000, retryMs: 700 })
  const [thread] = await waitFor({ label: 'the alert thread', timeout: 30_000, check: async () => { const found = await threads(); return found.length ? found : null } })
  // The thread shows before its message is posted.
  const text = await waitFor({ label: 'the alert text', check: async () => (await twin.discord.thread(thread!.id).text()) || null })
  expect(text).toContain('The anthropic login "work" on ')
  expect(text).toContain('needs a new sign-in (/login)')
  // Written after the post, so a failed post is tried again.
  const remembered = await waitFor({ label: 'the alert remembered', check: async () => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'login-alerts.json'), 'utf8')) as string[] } catch { return null } } })
  expect(remembered).toEqual(['anthropic/work'])
  // Later rounds, as after a restart of the bot: nothing more is posted.
  stop()
  stop = startLoginKeepalive(bot, { firstMs: 100, everyMs: 2_500, retryMs: 700 })
  await sleep(6_000)
  expect(await threads()).toHaveLength(1)
}, 60_000)
