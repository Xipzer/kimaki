// Fork: which category a new project channel goes in.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChannelType } from 'discord.js'
import { expect, test } from 'vitest'

import { openDb } from './db.ts'
import { addProjectChannel } from './project.ts'
import * as schema from './schema.ts'

test('with no category stored, a project add without --machine-name goes in the category that holds this bot\'s channels, not a new one named after the hostname', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-'))
  const opened = await openDb({ dataDir, migrate: true })
  if (opened instanceof Error) throw opened
  const { db } = opened
  const guildId = '100'
  await db.insert(schema.channel_directories).values([
    { channel_id: '11', directory: '/a', channel_type: 'text', guild_id: guildId },
    { channel_id: '12', directory: '/b', channel_type: 'text', guild_id: guildId },
  ])
  const channels: Array<Record<string, unknown>> = [
    { id: '1', type: ChannelType.GuildCategory, name: 'Kimaki Portable PC' },
    { id: '2', type: ChannelType.GuildCategory, name: 'Other' },
    { id: '11', type: ChannelType.GuildText, name: 'a', parent_id: '1' },
    { id: '12', type: ChannelType.GuildText, name: 'b', parent_id: '1' },
    { id: '13', type: ChannelType.GuildText, name: 'c', parent_id: '2' },
  ]
  const created: Array<Record<string, unknown>> = []
  const api = { guilds: {
    getChannels: async () => channels,
    createChannel: async (_guild: string, body: Record<string, unknown>) => {
      created.push(body)
      return { id: String(20 + created.length), name: body['name'] }
    },
  } }
  const added = await addProjectChannel({ api: api as never, db, guildId, directory: '/grit', machine: 'Printer' })
  expect(added).toMatchObject({ created: true })
  expect(created).toEqual([{ name: 'grit', type: ChannelType.GuildText, parent_id: '1' }])
  expect(await db.query.guild_categories.findFirst({ where: { guild_id: guildId } })).toMatchObject({ category_id: '1' })
})
