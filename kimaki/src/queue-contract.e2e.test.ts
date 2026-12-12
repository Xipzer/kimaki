import { expect, test } from 'vitest'
import { startOpencodeTestServer } from './test/harness.ts'

test('an inbox id identifies the delivered message after a lost response', async () => {
  const server = await startOpencodeTestServer({ matchers: [] })
  try {
    const client = await server.client()
    const session = await client.session.create({ location: { directory: server.projectDirectory } })
    const sessionID = session.id
    const id = 'msg_discord_12345'
    const item = await client.session.prompt({ sessionID, id, text: 'first' })
    await client.session.wait({ sessionID })
    const messages = await client.message.list({ sessionID })
    expect(messages.data.map(m => m.id)).toContain(item.id)
    expect(item.id).toBe(id)
  } finally { await server.stop() }
})
