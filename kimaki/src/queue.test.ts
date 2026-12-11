import { expect, test } from 'vitest'
import { echoPayloads, hubEcho, inputFields, formatEcho } from './queue.ts'
import { markdownPayloads } from './markdown/components.ts'

test('echo puts block markdown on the line below the prefix', () => {
  const texts = ['plain text', '# Title', '> quote', '- item', '1. step', '```ts\ncode\n```', '---', '| a | b |', '-# small', 'use #hashtag', '5 > 3', '**bold** start']
  expect(texts.map((text) => formatEcho({ username: 'CLI', text }))).toMatchInlineSnapshot(`
    [
      "-# » **CLI:** plain text",
      "-# » **CLI:**
    -# **Title**",
      "-# » **CLI:**
    -# > quote",
      "-# » **CLI:**
    -# - item",
      "-# » **CLI:**
    -# 1. step",
      "-# » **CLI:**
    \`\`\`ts
    code
    \`\`\`",
      "-# » **CLI:**
    -# ---",
      "-# » **CLI:**
    -# | a | b |",
      "-# » **CLI:**
    -# small",
      "-# » **CLI:** use #hashtag",
      "-# » **CLI:** 5 > 3",
      "-# » **CLI:** **bold** start",
    ]
  `)
})

test('echo is subtext, code blocks stay as they are', () => {
  const text = '## Plan\n\n- read `queue.ts`\n- run tests\n\n> quoted\n>\n> second\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n-# already small\nlast line'
  expect('\n' + formatEcho({ username: 'CLI', text })).toMatchInlineSnapshot(`
    "
    -# » **CLI:**
    -# **Plan**
    -# - read \`queue.ts\`
    -# - run tests
    -# > quoted
    -# > second
    \`\`\`ts
    const a = 1

    const b = 2
    \`\`\`
    -# already small
    -# last line"
  `)
})

test('long subtext echo splits into messages that keep subtext on every line', () => {
  const text = Array.from({ length: 120 }, (_, index) => `line ${index} of a long prompt sent from the CLI`).join('\n')
  const payloads = markdownPayloads(formatEcho({ username: 'CLI', text }))
  const lines = payloads.flatMap((payload) => String(Reflect.get(payload, 'content') ?? 'not text').split('\n'))
  expect(payloads.length).toBeGreaterThan(1)
  expect(lines.filter((line) => line !== '' && !line.startsWith('-# '))).toEqual([])
})

test('fork: a button click typed on the other chat is not mirrored as a message from the person', () => {
  const discord = { userId: '111', username: 'xipz', messageId: '1578000000000000001', threadId: '222', threadName: 't', attachments: [], home: 'discord' }
  const typed = inputFields({ payload: { text: 'hello there', metadata: { discord } }, channelId: '222', home: 'vocorum' })
  expect(typed.mirror).toMatchObject({ messageId: '1578000000000000001', userId: '111' })
  const click = inputFields({ payload: { text: 'User clicked: Approve and publish', metadata: { discord, sender: { clicked: true } } }, channelId: '222', home: 'vocorum' })
  expect(click).toMatchObject({ external: true, echo: null, mirror: undefined, text: 'User clicked: Approve and publish' })
})

test('fork: the echo of a queued prompt from the other chat carries a plain copy of it, readable after the reducer returns', async () => {
  const { emptyView, reduce } = await import('./thread-reducer.ts')
  const { DEFAULT_PREFS } = await import('./test/replay.ts')
  const sessionID = 'ses_root'
  const durable = { aggregateID: sessionID, seq: 1, version: 1 as const }
  const discord = { userId: '111', username: 'xipz', messageId: '1578000000000000001', threadId: '222', threadName: 't', attachments: [], home: 'vocorum' }
  const view = emptyView({ sessionId: sessionID, channelId: '222', directory: '/project', isNew: false, coordinator: false, home: 'discord' })
  const item = { id: 'msg_q', sessionID, time: { created: 1_000 }, type: 'user', delivery: 'queue', payload: { text: 'typed on the other chat', metadata: { discord } } }
  const queued = reduce({ view, prefs: DEFAULT_PREFS, event: { id: 'e1', created: 1_000, durable, type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_q', item } } as never })
  const delivered = reduce({ view: queued.view, prefs: DEFAULT_PREFS, event: { id: 'e2', created: 2_000, durable, type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_q' } } as never })
  const echo = delivered.effects.find((effect: any) => effect.type === 'send' && effect.mirror) as any
  // Read later, as the effects runner does: a revoked draft would throw here.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(echo.mirror.messageId).toBe('1578000000000000001')
  expect(echo.mirror.files).toEqual([])
})

test('fork: a long echo is one message on a Vocorum hub (it folds as one) and is split only for Discord', async () => {
  const { HUB_TEXT_LIMIT } = await import('./bot.ts')
  const echo = formatEcho({ username: 'xipz', text: 'And that was the whole voice note. '.repeat(120) })
  expect(echo.length).toBeGreaterThan(2000)
  const discord = echoPayloads(echo)
  expect(discord.length).toBeGreaterThan(1)
  for (const payload of discord) expect('content' in payload && payload.content.startsWith('-# ')).toBe(true)
  const hub = echoPayloads(echo, HUB_TEXT_LIMIT)
  expect(hub).toHaveLength(1)
  expect('content' in hub[0]! && hub[0].content.startsWith('-# » **xipz:**')).toBe(true)
})

test('fork: a merged prompt echoes as one message on a hub, the line then each part in order; Discord keeps the line', async () => {
  const { HUB_TEXT_LIMIT } = await import('./bot.ts')
  const fields = inputFields({ payload: { text: 'merged', metadata: { discord: { username: 'xipz', echo: 'Merged 2 queued messages', echoParts: '**xipz** 12:01: first\n**robin** 12:02: second' } } }, channelId: 'c' })
  expect(fields.echo).toBe('Merged 2 queued messages')
  const hub = hubEcho(fields)!
  expect(hub).toBe('-# » Merged 2 queued messages\n-# **xipz** 12:01: first\n-# **robin** 12:02: second')
  expect(echoPayloads(hub, HUB_TEXT_LIMIT)).toHaveLength(1)
  expect(hubEcho(inputFields({ payload: { text: 'x', metadata: { discord: { username: 'xipz', echo: 'A wake' } } }, channelId: 'c' }))).toBeUndefined()
})
