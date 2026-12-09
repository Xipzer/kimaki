// Fork (idea 26): the job card shows on both chats of a mirrored session, each bot editing its own copy.
import fs from 'node:fs'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

vi.hoisted(() => { process.env['KIMAKI_JOB_EDIT_EVERY_MS'] = '300' })

import { runLockRoute } from './lock-routes.ts'
import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import { seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDiscord = tempDataDir()
const dataHub = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let discord: BotHandle
let hub: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [{ id: 'ready', priority: 100, when: { latestUserTextIncludes: 'job-marker' }, then: { parts: textParts('Ready.') } }] }), startTwin()])
  await seedProjectChannel({ dataDir: dataDiscord, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await seedProjectChannel({ dataDir: dataHub, channelId: twin.quietChannelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  ;[discord, hub] = await Promise.all([
    startTestBot({ dataDir: dataDiscord, twin, server, mirror: { home: 'Discord', peerDataDirs: [dataHub] } }),
    startTestBot({ dataDir: dataHub, twin, server, mirror: { home: 'Vocorum', peerDataDirs: [dataDiscord] } }),
  ])
}, 60_000)

afterAll(async () => {
  await Promise.all([discord?.stop(), hub?.stop()])
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDiscord, { recursive: true, force: true })
  fs.rmSync(dataHub, { recursive: true, force: true })
})

test('one job, a card on each chat, both updated and both closed', async () => {
  const started = await send(discord, { channelId: twin.channelId, prompt: 'job-marker' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  const sessionId = started.sessionId!
  const hubThread = await waitFor({ label: 'hub thread', timeout: 10_000, check: async () => hub.store.getState().sessionThreads[sessionId] ?? null })
  await waitForFooter({ discord: twin.discord, threadId: hubThread })
  const call = async (route: string, input: Record<string, unknown>) => {
    const result = await runLockRoute(discord, { route, input: { sessionId, ...input }, signal: new AbortController().signal })
    if (result instanceof Error) throw result
  }
  const card = async (threadId: string) => (await twin.discord.thread(threadId).getMessages()).filter((m) => m.content.includes('**Copy**'))
  await call('job.set', { id: 'copy', label: 'Copy', value: 1, max: 4, unit: 'files' })
  for (const threadId of [started.threadId, hubThread]) await waitFor({ label: `card in ${threadId}`, check: async () => ((await card(threadId))[0]?.content.includes('1 of 4 files · 25%') ? true : null) })
  await call('job.set', { id: 'copy', value: 3 })
  for (const threadId of [started.threadId, hubThread]) await waitFor({ label: `update in ${threadId}`, check: async () => ((await card(threadId))[0]?.content.includes('3 of 4 files · 75%') ? true : null) })
  await call('job.done', { id: 'copy', failed: 'disk full' })
  for (const threadId of [started.threadId, hubThread]) {
    await waitFor({ label: `closed in ${threadId}`, check: async () => ((await card(threadId))[0]?.content.startsWith('✗ **Copy** · 3 of 4 files') ? true : null) })
    expect(await card(threadId)).toHaveLength(1)
    expect((await card(threadId))[0]!.content).toContain(': disk full')
  }
})
