// Fork: a prompt for another machine's channel is cut to a preview with the whole in a file only
// where the chat has a message limit.
import { expect, test } from 'vitest'

import { REMOTE_PROMPT_FILE, remoteEnvelope } from './remote-send.ts'

test('a long prompt travels as a file on Discord and whole on a hub', () => {
  const prompt = `Count ${'x'.repeat(2500)} end`
  const onDiscord = remoteEnvelope({ prompt, threadId: '123' })
  if (onDiscord instanceof Error) throw onDiscord
  expect(onDiscord.content).toHaveLength(1991)
  expect(onDiscord.attachments.map((file) => file.name)).toEqual([REMOTE_PROMPT_FILE])
  expect(onDiscord.footer).toContain('"promptFile"')

  const onHub = remoteEnvelope({ prompt, threadId: '123' }, 1_000_000)
  if (onHub instanceof Error) throw onHub
  expect(onHub.content).toBe(prompt)
  expect(onHub.attachments).toEqual([])
  expect(onHub.footer).not.toContain('promptFile')
})
