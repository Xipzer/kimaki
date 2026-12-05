// Fork: `kimaki session queue list` reads as a list, not OpenCode's raw items.
import { expect, test } from 'vitest'

import { queueLines } from './session.ts'

test('one line per waiting prompt: position, sender, wait, text, and how to remove it', () => {
  const now = Date.parse('2026-12-05T10:00:00Z')
  const items = [
    { id: 'msg_discord_1', time: { created: now - 90_000 }, payload: { text: `Check the crates\n\n<discord-user name="Xipz" user-id="1" />`, metadata: { discord: { username: 'Xipz' } } } },
    { id: 'msg_cli_2', time: { created: now - 5_000 }, payload: { text: `Relay ${'x'.repeat(200)}`, files: [{}, {}] } },
  ]
  expect(queueLines(items, now)).toBe(
    '1. Xipz, 2m ago: Check the crates\n   remove: kimaki session queue remove msg_discord_1\n' +
      `2. cli or routine, 5s ago: Relay ${'x'.repeat(93)}… (+2 files)\n   remove: kimaki session queue remove msg_cli_2\n`,
  )
  expect(queueLines([], now)).toBe('Nothing is queued.\n')
})
