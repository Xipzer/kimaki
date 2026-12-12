// Fork: queues reported to a Vocorum hub and its queue buttons (docs/agent-queues.md there).
import fs from 'node:fs'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import type { BotHandle } from './main.ts'
import { createJobs } from './jobs.ts'
import { runLockRoute } from './lock-routes.ts'
import { send } from './prompt.ts'
import { TEST_USER_ID, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForBotMessageContaining, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const reply = (marker: string, text: string): DeterministicMatcher => ({ id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } })
const matchers = [slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 4_000 }), reply('apple-marker', 'apple ok'), reply('pear-marker', 'pear ok'), { id: 'merged', priority: 70, when: { latestUserTextRegex: '^2 queued messages, merged into one' }, then: { parts: textParts('merged ok') } }]

type Call = { method: string; path: string; body: any }
const calls: Call[] = []
let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
const dataDir = tempDataDir()

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers }), startTwin({ gateway: true })])
  const origin = new URL(twin.discord.restUrl).origin, originalFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (url.origin !== origin || !/^\/hub\/(hello|queues|jobs)/.test(url.pathname)) return originalFetch(input, init)
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null })
    return Response.json(url.pathname === '/hub/hello' ? { features: ['delivery', 'jobs'] } : url.pathname.startsWith('/hub/jobs') ? { job: {} } : { threads: 0, emptied: 0, refused: [] })
  })
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
  bot.discord.prependListener('raw', (packet: { t?: string; d?: { content?: string; delivery?: string } }) => {
    if (packet.t === 'MESSAGE_CREATE' && packet.d?.content?.includes('[queue]')) packet.d.delivery = 'queue'
  })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await Promise.all([server?.stop(), twin?.stop()])
  vi.restoreAllMocks()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const reports = (thread: string) => calls.filter((c) => c.method === 'PUT' && c.path === `/hub/queues/${thread}`).map((c) => c.body)
const waitReport = (thread: string, label: string, check: (body: any) => boolean) =>
  waitFor({ label, timeout: 15_000, check: async () => reports(thread).find(check) ?? null })

async function click(thread: string, customId: string) {
  const messages = await twin.discord.thread(thread).getMessages()
  const { id } = await twin.discord.simulateButtonClick({ channelId: thread, userId: TEST_USER_ID, messageId: messages.at(-1)!.id, customId, guildId: twin.discord.guildId })
  const response = await waitFor({ label: `answer to ${customId}`, check: async () => {
    const row = await twin.discord.prisma.interactionResponse.findUnique({ where: { interactionId: id } })
    return row?.acknowledged ? row : null
  } })
  return { type: response?.type, data: response?.data ? JSON.parse(response.data) : null }
}

test('hello, then the queue as it changes, and the queue buttons', async () => {
  await waitFor({ label: 'hello and sweep', check: async () => calls.some((c) => c.path === '/hub/hello') && calls.some((c) => c.path === '/hub/queues') || null })
  expect(calls.find((c) => c.path === '/hub/hello')?.body).toEqual({ features: ['delivery', 'delivery-v1', 'live', 'jobs', 'send-once', 'activity-v1', 'machine-stats', 'machine-log'] })

  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Busy slow-marker' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 8_000 })).id
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread, text: '*using ' })
  const user = twin.discord.thread(thread).user(TEST_USER_ID)
  const apple = await user.sendMessage({ content: 'apple-marker [queue]' })
  const pear = await user.sendMessage({ content: 'pear-marker [queue]' })
  const ids = (body: any) => body.items.map((i: any) => i.messageId)
  const both = await waitReport(thread, 'both queued', (b) => b.items.length === 2)
  expect(ids(both)).toEqual([apple.id, pear.id])
  expect(both.items[0]).toMatchObject({ id: `m${apple.id}`, messageId: apple.id })

  expect(await click(thread, `queue:first:m${pear.id}`)).toEqual({ type: 6, data: null })
  await waitReport(thread, 'pear first', (b) => b.items.length === 2 && ids(b)[0] === pear.id)
  // A move keeps every item: nothing is reported as gone.
  expect(reports(thread).flatMap((b) => b.left)).toEqual([])

  expect(await click(thread, `queue:remove:m${apple.id}`)).toEqual({ type: 6, data: null })
  const removed = await waitReport(thread, 'apple removed', (b) => b.left.some((l: any) => l.id === `m${apple.id}`))
  expect(removed.left).toEqual([{ id: `m${apple.id}`, outcome: 'removed', messageId: apple.id }])
  expect(ids(removed)).toEqual([pear.id])

  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread, text: 'pear ok' })
  await waitReport(thread, 'pear delivered', (b) => b.left.some((l: any) => l.id === `m${pear.id}` && l.outcome === 'delivered'))
  expect(await click(thread, `queue:remove:m${pear.id}`)).toEqual({ type: 6, data: { outcome: 'started' } })
  expect(await click(thread, 'queue:remove:mnothing')).toEqual({ type: 6, data: { outcome: 'gone' } })
  // The thread's merge setting rides on its report.
  expect(reports(thread).at(-1).merge_auto).toBe(false)
  bot.features.queueMerge.setAuto(bot, thread, true)
  await waitReport(thread, 'merge auto on', (b) => b.merge_auto === true)
  bot.features.queueMerge.setAuto(bot, thread, false)
  await waitReport(thread, 'merge auto off', (b) => b === reports(thread).at(-1) && b.merge_auto === false)
  // seq only grows.
  const seqs = reports(thread).map((b) => b.seq)
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  expect(new Set(seqs).size).toBe(seqs.length)
})

test('fork (queue-merge.ts): a merge reports where each part went and the merged item lists its parts; Discord shows one line', async () => {
  await twin.discord.channel(twin.channelId).user(TEST_USER_ID).sendMessage({ content: 'Merge slow-marker' })
  const thread = (await twin.discord.channel(twin.channelId).waitForThread({ timeout: 8_000, predicate: (t) => t.name?.includes('Merge') ?? false })).id
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread, text: '*using ' })
  const user = twin.discord.thread(thread).user(TEST_USER_ID)
  const fig = await user.sendMessage({ content: 'fig-part [queue]' })
  const plum = await user.sendMessage({ content: 'plum-part [queue]' })
  await waitReport(thread, 'both queued', (b) => b.items.length === 2)
  const result = await bot.features.queueMerge.merge(bot, thread)
  if (result instanceof Error) throw result
  expect(result.merged).toBe(2)
  const merged = await waitReport(thread, 'merged item', (b) => b.items.some((i: any) => i.parts))
  const item = merged.items.find((i: any) => i.parts)
  expect(item.id).toMatch(/^msg_merged_\d+$/)
  expect(item.parts.map((p: any) => [p.id, p.messageId, p.text])).toEqual([[`m${fig.id}`, fig.id, 'fig-part [queue]'], [`m${plum.id}`, plum.id, 'plum-part [queue]']])
  expect(item.parts[0].from).toMatchObject({ name: 'tommy' })
  const left = reports(thread).flatMap((b) => b.left).filter((l: any) => l.id === `m${fig.id}` || l.id === `m${plum.id}`)
  expect(left).toEqual([{ id: `m${fig.id}`, outcome: 'delivered', mergedInto: item.id, messageId: fig.id }, { id: `m${plum.id}`, outcome: 'delivered', mergedInto: item.id, messageId: plum.id }])
  await waitForBotMessageContaining({ discord: twin.discord, threadId: thread, text: 'merged ok' })
  const text = await twin.discord.thread(thread).text()
  expect(text).toContain('Merged 2 queued messages')
  expect(text).not.toMatch(/\*\*tommy\*\* \d\d:\d\d: fig-part/)
})

test('overdue and legacy stalled jobs close before hello, survive a restart and leave the hub bar', async () => {
  const dir = tempDataDir()
  const file = `${dir}/jobs.json`
  const restored = { ...bot, dataDir: dir }
  const threadId = twin.channelId
  const base = { threadId, sessionId: 'fixture', label: 'Checks', value: 2, max: 5, unit: 'files', detail: null, reason: null, startedAt: 0, updatedAt: 10_000, endedAt: null, staleAfterS: 120, messageId: null }
  fs.writeFileSync(file, JSON.stringify([
    { ...base, id: 'late', state: 'running' },
    { ...base, id: 'legacy', state: 'stalled' },
    { ...base, id: 'live', state: 'running', updatedAt: 199_000 },
  ]))
  const jobs = () => createJobs({ now: () => 200_000 })
  const first = jobs()
  const stop = first.start(restored)
  try {
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject([
      { id: 'late', state: 'failed', endedAt: 200_000 },
      { id: 'legacy', state: 'failed', endedAt: 200_000 },
      { id: 'live', state: 'running', endedAt: null },
    ])
  } finally {
    stop()
  }
  const second = jobs()
  const close = second.start(restored)
  try {
    second.setHub(true)
    for (const id of ['late', 'legacy', 'live']) {
      const put = await waitFor({ label: id, check: async () => calls.find((c) => c.path === `/hub/jobs/${threadId}/${id}`) ?? null })
      expect(put.body).toMatchObject(id === 'live' ? { state: 'running' } : { state: 'failed', value: 2, max: 5, error: 'stale: no update for 120s', at: 200_000 })
    }
  } finally {
    close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('fork (jobs.ts): a hub with the jobs feature gets every change of a live job, with the card message, and its removal', async () => {
  const started = await send(bot, { channelId: twin.channelId, prompt: 'hub job hello' })
  if (started instanceof Error) throw started
  const thread = started.threadId
  const sessionId = started.sessionId!
  const run = async (route: string, input: Record<string, unknown>) => {
    const result = await runLockRoute(bot, { route, input: { sessionId, ...input }, signal: new AbortController().signal })
    if (result instanceof Error) throw result
  }
  const puts = () => calls.filter((c) => c.path === `/hub/jobs/${thread}/dl`)
  await run('job.set', { id: 'dl', label: 'Model download', value: 10, max: 200, unit: 'GB' })
  const first = await waitFor({ label: 'first PUT', check: async () => puts()[0] ?? null })
  const card = (await twin.discord.thread(thread).getMessages()).find((m) => m.content.includes('**Model download**'))!
  // The hub's first word of the job already names the card's message.
  expect(first).toMatchObject({ method: 'PUT', body: { label: 'Model download', state: 'running', value: 10, max: 200, unit: 'GB', detail: null, error: null, stale_after_s: 120, message_id: card.id } })
  expect(typeof first.body.at).toBe('number')
  await run('job.set', { id: 'dl', value: 60 })
  await waitFor({ label: 'progress PUT', check: async () => (puts().some((c) => c.body?.value === 60) ? true : null) })
  await run('job.done', { id: 'dl', failed: 'disk full' })
  await waitFor({ label: 'failed PUT', check: async () => (puts().some((c) => c.body?.state === 'failed' && c.body.error === 'disk full') ? true : null) })
  await run('job.set', { id: 'dl', label: 'Model download', value: 1, max: 200 })
  await waitFor({ label: 'second job', check: async () => (puts().filter((c) => c.body?.state === 'running' && c.body.value === 1).length ? true : null) })
  await run('job.remove', { id: 'dl' })
  await waitFor({ label: 'DELETE', check: async () => (puts().some((c) => c.method === 'DELETE') ? true : null) })
})
