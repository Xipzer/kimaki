import fs from 'node:fs'
import { test,expect } from 'vitest'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitForFooter } from './test/harness.ts'

test('an imported thread takes the first hub message after the Discord bot has gone away', async () => {
  const peer = tempDataDir(), dataDir = tempDataDir()
  const server = await startOpencodeTestServer({matchers:[]})
  const twin = await startTwin({gateway:true})
  const channel = twin.discord.channel(twin.channelId)
  try {
    for (const dir of [peer,dataDir]) await seedProjectChannel({ dataDir:dir, channelId:twin.channelId, guildId:twin.discord.guildId, directory:server.projectDirectory })
    const discord = await startTestBot({dataDir:peer,twin,server})
    await channel.user(TEST_USER_ID).sendMessage({content:'before import'})
    const thread = await channel.waitForThread({timeout:8000})
    await waitForFooter({discord:twin.discord,threadId:thread.id})
    const sessionID = discord.store.getState().roots[thread.id]!
    await discord.stop()
    const hub = await startTestBot({dataDir,twin,server,mirror:{home:'Vocorum',peerDataDirs:[peer]}})
    try {
      expect(hub.store.getState().roots[thread.id]).toBe(sessionID)
      await twin.discord.thread(thread.id).user(TEST_USER_ID).sendMessage({content:'after import'})
      await waitForFooter({discord:twin.discord,threadId:thread.id,count:2})
      const messages = await (await server.client()).message.list({sessionID,type:'user'})
      expect(messages.data.map(m=>m.type==='user' && m.text)).toContain('after import')
    } finally { await hub.stop() }
  } finally {
    await Promise.all([server.stop(),twin.stop()])
    for (const dir of [peer,dataDir]) fs.rmSync(dir,{recursive:true,force:true})
  }
},60000)
