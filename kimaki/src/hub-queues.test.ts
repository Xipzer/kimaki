// Fork: queue item ids for the hub report must be unique per thread.
import { expect, test } from 'vitest'

import { itemIdOf } from './hub-queues.ts'

test('a Discord message id maps to m<id>; a CLI prompt id (a UUID, even one starting with digits) keeps its own id', () => {
  expect(itemIdOf('msg_discord_1579137504907366521')).toBe('m1579137504907366521')
  expect(itemIdOf('msg_discord_1579137504907366521_f2')).toBe('m1579137504907366521')
  const a = itemIdOf('msg_discord_1c324409-af41-41cb-b9ff-d7d6e26e3dd5')
  const b = itemIdOf('msg_discord_1acc81b7-bf8b-4b57-965c-1d51714e2a5a')
  expect(a).toBe('msg_discord_1c324409-af41-41cb-b9ff-d7d6e26e3dd5')
  expect(a).not.toBe(b)
  expect(itemIdOf('msg_discord_6311a36e-c60d-4f68-8459-325ab919415a')).toBe('msg_discord_6311a36e-c60d-4f68-8459-325ab919415a')
})
