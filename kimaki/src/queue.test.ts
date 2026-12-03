import { expect, test } from 'vitest'
import { inputFields, formatEcho } from './queue.ts'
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
