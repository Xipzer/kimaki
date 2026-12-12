// Fork (idea 26): a live job card is one message edited in place with no model turn; it says when updates stop.
import fs from 'node:fs'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

vi.hoisted(() => {
  process.env['KIMAKI_JOB_EDIT_EVERY_MS'] = '300'
  process.env['KIMAKI_JOB_MIN_STALE_S'] = '1'
})

import { cardText, hubBody, progressLine, type Job } from './jobs.ts'
import { runLockRoute } from './lock-routes.ts'
import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import { seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDir = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [
    { id: 'start', priority: 100, when: { latestUserTextIncludes: 'job-marker' }, then: { parts: textParts('Download started.') } },
    { id: 'woken', priority: 200, when: { latestUserTextIncludes: 'Your job "Model download"' }, then: { parts: textParts('Download checked.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  bot = await startTestBot({ dataDir, twin, server })
  await warmUp({ server })
}, 60_000)
afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const job = (over: Partial<Job>): Job => ({ id: 'dl', sessionId: 's', label: 'Model download', value: 33.2, max: 304.5, unit: 'GB', detail: '8 files', state: 'running', reason: null, startedAt: 0, updatedAt: 60_000, endedAt: null, staleAfterS: 120, threadId: 't', messageId: null, ...over })

test('the card as text: running, stalled, done, failed, and a job with no total', () => {
  expect(cardText(job({}))).toBe('**Model download** · 33.2 of 304.5 GB · 10% ▰▱▱▱▱▱▱▱▱▱ · 8 files · updated <t:60:R>')
  expect(cardText(job({ state: 'stalled' }))).toBe('⚠ **Model download** · 33.2 of 304.5 GB · 10% ▰▱▱▱▱▱▱▱▱▱ · 8 files · stalled, last update <t:60:t> (<t:60:R>)')
  expect(cardText(job({ state: 'done', value: 304.5, endedAt: 4_320_000, detail: null }))).toBe('✓ **Model download** · 304.5 of 304.5 GB · 100% ▰▰▰▰▰▰▰▰▰▰ · done in 1h 12m')
  expect(cardText(job({ state: 'failed', reason: 'disk full', endedAt: 90_000, detail: null }))).toBe('✗ **Model download** · 33.2 of 304.5 GB · 10% ▰▱▱▱▱▱▱▱▱▱ · failed after 1m 30s: disk full')
  expect(progressLine({ value: 1200, max: null, unit: 'tests' })).toBe('1200 tests')
  expect(progressLine({ value: null, max: null, unit: null })).toBe('')
})

test('what a hub gets: its contract fields, the card message once there is one, the failure as error', () => {
  expect(hubBody(job({ messageId: '77' }))).toEqual({ label: 'Model download', state: 'running', value: 33.2, max: 304.5, unit: 'GB', detail: '8 files', error: null, stale_after_s: 120, message_id: '77', at: 60_000 })
  expect(hubBody(job({ state: 'failed', reason: 'disk full', endedAt: 90_000, max: 0 }))).toEqual({ label: 'Model download', state: 'failed', value: 33.2, max: null, unit: 'GB', detail: '8 files', error: 'disk full', stale_after_s: 120, at: 90_000 })
})

test('job set updates one card, closes stale work, recovers on fresh progress, and done can wake the session', async () => {
  const started = await send(bot, { channelId: twin.channelId, prompt: 'job-marker' })
  if (started instanceof Error) throw started
  await waitForFooter({ discord: twin.discord, threadId: started.threadId })
  const thread = twin.discord.thread(started.threadId)
  const sessionId = started.sessionId!
  const call = async (name: 'job.set' | 'job.done' | 'job.remove', input: Record<string, unknown>) => {
    const result = await runLockRoute(bot, { route: name, input: { sessionId, ...input }, signal: new AbortController().signal })
    if (result instanceof Error) throw result
    return result
  }
  const cards = async () => (await thread.getMessages()).filter((m) => m.content.includes('**Model download**'))
  // The agent was told about the card with its first instructions.
  expect(server.model.requests.find((request) => request.latestUserText.includes('job-marker'))?.raw).toContain('Live job card: for a job that will run longer than about 2 minutes')
  const requests = server.model.requests.length

  await call('job.set', { id: 'dl', label: 'Model download', value: 10, max: 200, unit: 'GB', staleAfterS: 1.5 })
  const first = await waitFor({ label: 'card', check: async () => (await cards())[0] ?? null })
  expect(first.content).toMatch(/^\*\*Model download\*\* · 10 of 200 GB · 5% ▰▱▱▱▱▱▱▱▱▱ · updated <t:\d+:R>$/)

  // Updates faster than the edit limit collapse into the latest value, in the same message.
  await call('job.set', { id: 'dl', value: 50 })
  await call('job.set', { id: 'dl', value: 100, detail: '4 of 8 files' })
  await waitFor({ label: 'edited', check: async () => ((await cards())[0]?.content.includes('100 of 200 GB · 50%') ? true : null) })
  expect(await cards()).toHaveLength(1)
  expect((await cards())[0]!.id).toBe(first.id)
  expect((await cards())[0]!.content).toContain('4 of 8 files')

  // Expiry closes the active card without reporting success or losing the last value.
  await waitFor({ label: 'stale', check: async () => ((await cards())[0]?.content.includes('stale') ? true : null) })
  expect((await cards())[0]!.content).toContain('100 of 200 GB · 50%')
  expect(JSON.parse(fs.readFileSync(`${dataDir}/jobs.json`, 'utf8'))[0]).toMatchObject({
    state: 'failed', reason: 'stale: no update for 1.5s', endedAt: expect.any(Number), value: 100,
  })
  await call('job.set', { id: 'dl', value: 150 })
  await waitFor({ label: 'running again', check: async () => ((await cards())[0]?.content.startsWith('**Model download** · 150 of 200 GB') ? true : null) })

  // Nothing so far started a model turn.
  expect(server.model.requests.length).toBe(requests)
  expect(JSON.parse(fs.readFileSync(`${dataDir}/jobs.json`, 'utf8'))[0]).toMatchObject({ id: 'dl', messageId: first.id, state: 'running', reason: null, endedAt: null })

  await call('job.done', { id: 'dl', wake: true })
  await waitFor({ label: 'done', check: async () => ((await cards())[0]?.content.startsWith('✓ **Model download** · 200 of 200 GB · 100%') ? true : null) })
  await waitFor({ label: 'woken', timeout: 15_000, check: async () => ((await thread.text()).includes('Download checked.') ? true : null) })
  expect(await cards()).toHaveLength(1)
  // A card started by mistake is removed, message and all.
  await call('job.set', { id: 'oops', label: 'Wrong job', value: 1 })
  await waitFor({ label: 'wrong card', check: async () => ((await thread.getMessages()).some((m) => m.content.includes('**Wrong job**')) ? true : null) })
  const removed = await runLockRoute(bot, { route: 'job.remove', input: { sessionId, id: 'oops' }, signal: new AbortController().signal })
  expect(removed).toEqual({ data: { id: 'oops', removed: true } })
  expect((await thread.getMessages()).some((m) => m.content.includes('**Wrong job**'))).toBe(false)
  // A second done has nothing to close.
  const again = await runLockRoute(bot, { route: 'job.done', input: { sessionId, id: 'dl' }, signal: new AbortController().signal })
  expect(again instanceof Error && again.message).toBe('No running job "dl" in this thread')
})
