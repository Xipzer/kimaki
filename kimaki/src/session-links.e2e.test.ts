import os from 'node:os'
import fs from 'node:fs'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { runLockRoute } from './lock-routes.ts'
import { contextOf, lifecycleOf, type AgentRow } from './agents-directory.ts'
import { send } from './prompt.ts'
import { LINKS_INSTRUCTION_KEY } from './session-links.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let server: OpencodeTestServer
let twin: TestTwin
let bot: BotHandle
let dataDir: string

beforeAll(async () => {
  dataDir = tempDataDir()
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ matchers: [] }), startTwin()])
  await seedProjectChannel({ dataDir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, twin, server })
}, 60_000)

afterAll(async () => {
  await bot?.stop()
  await twin?.stop()
  await server?.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function start(name: string, extra: { parentSessionId?: string; senderSessionId?: string } = {}) {
  const sent = await send(bot, { channelId: twin.channelId, prompt: `Start ${name}`, name, ...extra })
  if (sent instanceof Error || !sent.sessionId) throw sent
  await waitForFooter({ discord: twin.discord, threadId: sent.threadId })
  return { threadId: sent.threadId, sessionId: sent.sessionId }
}

// Linked session IDs in the order the entry shows them.
async function linked(sessionId: string) {
  const entries = await (await server.client()).session.instructions.entry.list({ sessionID: sessionId })
  const entry = entries.find((item) => item.key === LINKS_INSTRUCTION_KEY)
  return [...String(entry?.value ?? '').matchAll(/session (ses_\w+)/g)].map((match) => match[1])
}

test('sends, parents and named threads link sessions both ways; the CLI edits the list', async () => {
  const a = await start('link-a')
  const b = await start('link-b', { parentSessionId: a.sessionId })
  expect(await linked(b.sessionId)).toEqual([a.sessionId])
  expect(await linked(a.sessionId)).toEqual([b.sessionId])

  const c = await start('link-c')
  const prompted = await send(bot, { threadId: c.threadId, prompt: 'Status from link-a', senderSessionId: a.sessionId })
  if (prompted instanceof Error) throw prompted
  await waitForFooter({ discord: twin.discord, threadId: c.threadId, count: 2 })
  expect(await linked(a.sessionId)).toEqual([c.sessionId, b.sessionId])

  // A person names a thread in a prompt: the two sessions are linked.
  await twin.discord.thread(b.threadId).user(TEST_USER_ID).sendMessage({ content: `Ask <#${c.threadId}> about it` })
  await waitForFooter({ discord: twin.discord, threadId: b.threadId, count: 2 })
  expect(await linked(c.sessionId)).toEqual([b.sessionId, a.sessionId])

  const signal = new AbortController().signal
  const removed = await runLockRoute(bot, { route: 'session.links', input: { sessionId: c.sessionId, remove: a.sessionId }, signal })
  if (removed instanceof Error) throw removed
  expect(await linked(c.sessionId)).toEqual([b.sessionId])
  expect(await linked(a.sessionId)).toEqual([b.sessionId])
  const added = await runLockRoute(bot, { route: 'session.links', input: { sessionId: c.sessionId, add: `https://discord.com/channels/${twin.discord.guildId}/${a.threadId}` }, signal })
  if (added instanceof Error) throw added
  expect(await linked(c.sessionId)).toEqual([a.sessionId, b.sessionId])
  expect((added.data as { links: Array<{ source: string }> }).links.map((link) => link.source)).toEqual(['manual', 'mention'])
}, 120_000)

test('fork: the directory of agents lists each session thread once, with its role, status and context size', async () => {
  const signal = new AbortController().signal
  const list = async (input = {}) => ((await runLockRoute(bot, { route: 'agents.list', input, signal })) as { data: { agents: AgentRow[] } }).data.agents
  const agents = await list()
  // Every thread of this bot, newest first, none twice.
  expect(new Set(agents.map((agent) => agent.thread)).size).toBe(agents.length)
  expect(agents.length).toBeGreaterThanOrEqual(3)
  const [first] = agents
  expect(first).toMatchObject({ session: bot.store.getState().roots[first!.thread], machine: os.hostname(), project: server.projectDirectory, status: 'idle', lifecycle: 'idle', role: null })
  expect(first!.name).toBeTruthy()
  // What its next turn carries: the size of the last answer's context, not the session's running total.
  // (The test model reports no usage, so the number here is 0; the sum is checked below.)
  expect(first!.contextTokens).toBe(0)
  expect(contextOf({ input: 10, output: 2, reasoning: 1, cache: { read: 300, write: 40 } })).toBe(353)
  expect(contextOf(null)).toBeNull()
  expect([
    lifecycleOf({ status: 'busy', queued: 0, routine: true, archived: false }),
    lifecycleOf({ status: 'idle', queued: 2, routine: false, archived: false }),
    lifecycleOf({ status: 'idle', queued: 0, routine: true, archived: false }),
    lifecycleOf({ status: 'waiting', queued: 0, routine: false, archived: false }),
    lifecycleOf({ status: 'busy', queued: 0, routine: false, archived: true }),
  ]).toEqual(['live', 'live', 'routine', 'idle', 'done'])
  expect(first!.url).toBe(`https://discord.com/channels/${twin.discord.guildId}/${first!.thread}`)
  expect(Date.parse(first!.lastActive)).toBeGreaterThan(Date.now() - 5 * 60_000)

  // A role line set with `kimaki session role` shows here, also where no hub is.
  expect(await runLockRoute(bot, { route: 'session.role', input: { threadId: first!.thread, text: 'Keeps   the links tidy' }, signal })).toMatchObject({ data: { roleLine: 'Keeps the links tidy' } })
  expect((await list()).find((agent) => agent.thread === first!.thread)?.role).toBe('Keeps the links tidy')
  await runLockRoute(bot, { route: 'session.role', input: { threadId: first!.thread, clear: true }, signal })
  expect((await list()).find((agent) => agent.thread === first!.thread)?.role).toBeNull()

  // An archived thread is done: left out unless asked for.
  const open = await bot.discord.channels.fetch(first!.thread)
  if (open?.isThread()) await open.setArchived(true)
  await waitFor({ label: 'the archive seen by the bot', check: async () => { const channel = bot.discord.channels.cache.get(first!.thread); return channel?.isThread() && channel.archived ? true : null } })
  expect((await list()).some((agent) => agent.thread === first!.thread)).toBe(false)
  expect((await list({ all: true })).find((agent) => agent.thread === first!.thread)).toMatchObject({ lifecycle: 'done' })
})

test('a send from another machine links the remote session and names it under the prompt', async () => {
  const d = await start('link-d')
  const remote = { sourceThreadId: '222222222222222222', sourceMachine: 'Projector' }
  // Only the thread is known first: a placeholder, replaced once the session is named.
  const first = await send(bot, { threadId: d.threadId, prompt: 'Hello from the other machine', ...remote })
  if (first instanceof Error) throw first
  await waitForFooter({ discord: twin.discord, threadId: d.threadId, count: 2 })
  expect(await linked(d.sessionId)).toEqual([])
  const second = await send(bot, { threadId: d.threadId, prompt: 'Again', sourceSessionId: 'ses_0123456789abcdefABCDEFghij', ...remote })
  if (second instanceof Error) throw second
  await waitForFooter({ discord: twin.discord, threadId: d.threadId, count: 3 })
  expect(await linked(d.sessionId)).toEqual(['ses_0123456789abcdefABCDEFghij'])
  const listed = await runLockRoute(bot, { route: 'session.links', input: { sessionId: d.sessionId }, signal: new AbortController().signal })
  if (listed instanceof Error) throw listed
  expect((listed.data as { links: Array<{ sessionId: string; machine: string | null }> }).links.map((link) => [link.sessionId, link.machine])).toEqual([['ses_0123456789abcdefABCDEFghij', 'Projector']])
  const entries = await (await server.client()).session.instructions.entry.list({ sessionID: d.sessionId })
  expect(String(entries.find((item) => item.key === LINKS_INSTRUCTION_KEY)?.value)).toContain('thread 222222222222222222 · session ses_0123456789abcdefABCDEFghij · on Projector')
  const messages = await (await server.client()).message.list({ sessionID: d.sessionId, order: 'asc' })
  expect(JSON.stringify(messages.data)).toContain('from Projector · thread 222222222222222222 · session ses_0123456789abcdefABCDEFghij')
}, 120_000)
