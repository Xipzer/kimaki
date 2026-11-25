// Optional consumer gate. Takes a local *source checkout*, never a running hub URL.
// Uses that checkout's own disposable loopback test helper and a newly registered bot.
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { startTwin } from './harness.ts'

export async function boardReceiver(parentId: string, threadIds: string[]) {
  const source = process.env['VOCORUM_BOARD_TEST_SOURCE']
  if (!source) {
    const twin = await startTwin({ gateway: true })
    for (const id of threadIds) await twin.discord.prisma.channel.create({ data: { id, guildId: twin.discord.guildId, parentId, type: 11, name: 'sample' } })
    return { discord: twin.discord, guildId: twin.discord.guildId, stop: twin.stop, view: null }
  }
  if (!path.isAbsolute(source)) throw new Error('Specify an absolute local Vocorum source directory.')
  const { startTestHub, pairedDevice } = await tsImport(pathToFileURL(path.join(source, 'tests/helpers.ts')).href, import.meta.url)
  const temp = await startTestHub({ extensions: [] })
  try {
    const { hub, config } = temp
    if (new URL(hub.localUrl).hostname !== '127.0.0.1') throw new Error('Expected a loopback test hub')
    const cred = await hub.store.addBot('greenhouse-fixture'); await hub.reload()
    await hub.twin.prisma.channel.create({ data: { id: parentId, type: 0, guildId: config.guildId, name: 'sample-project' } })
    for (const id of threadIds) await hub.twin.prisma.channel.create({ data: { id, guildId: config.guildId, parentId, type: 11, name: 'sample' } })
    const reader = await pairedDevice(hub)
    return { discord: { restUrl: `${hub.localUrl}/api`, botUserId: String(config.botUserId), botToken: `${cred.clientId}:${cred.secret}` }, guildId: String(config.guildId), stop: () => temp.cleanup(),
      view: async (id: string) => (await reader.json(`/client/threads/${id}/panels`)).board as null | { message_id: string; machine: string; versions: { v: number; title: string; markdown: string }[] },
    }
  } catch (e) { await temp.cleanup(); throw e }
}
