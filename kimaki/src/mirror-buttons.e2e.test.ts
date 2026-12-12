// Fork (mirror.ts, agent-ui.ts): `kimaki buttons` in a session both chats serve (Discord and hub bots on one
// machine) is one choice. A click on either copy sends it once and closes both copies with the clicked line;
// a click on the other copy, still on screen, sends nothing.
import fs from 'node:fs'
import { ComponentType, type APIMessage } from 'discord.js'
import { afterAll, beforeAll, expect, test } from 'vitest'

import { runLockRoute } from './lock-routes.ts'
import type { BotHandle } from './main.ts'
import { send } from './prompt.ts'
import {createSleep,cancelSleep} from './sleeps.ts'
import {scriptedTurn} from './test/harness.ts'
import { TEST_USER_ID, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, textParts, waitFor, waitForFooter, warmUp, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

const dataDiscord = tempDataDir()
const dataHub = tempDataDir()
let server: OpencodeTestServer
let twin: TestTwin
let discord: BotHandle
let hub: BotHandle

beforeAll(async () => {
  ;[server, twin] = await Promise.all([startOpencodeTestServer({ models:{'deterministic-spare':{name:'Spare'}}, permissions:[{action:'shell',resource:'echo guarded*',effect:'ask'}],matchers: [
    {id:'resumed',priority:300,when:{latestUserTextIncludes:'Continue the task from where it stopped'},then:{parts:textParts('Continued.')}},
    {id:'blocked',priority:250,when:{latestUserTextIncludes:'blocked-marker'},then:{parts:[{type:'error',error:{message:'Request blocked by content filtering policy'}}]}},
    ...scriptedTurn({marker:'guarded-marker',steps:[{id:'call-guard',tool:'shell',input:{command:'echo guarded-check',description:'Guarded echo'}}],finalText:'Guard complete.'}),
    { id: 'ready', priority: 100, when: { latestUserTextIncludes: 'ready-marker' }, then: { parts: textParts('Ready.') } },
    { id: 'click', priority: 200, when: { latestUserTextIncludes: 'User clicked:' }, then: { parts: textParts('Choice noted.') } },
  ] }), startTwin()])
  await seedProjectChannel({ dataDir: dataDiscord, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await seedProjectChannel({ dataDir: dataHub, channelId: twin.quietChannelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
  await warmUp({ server })
  ;[discord, hub] = await Promise.all([
    startTestBot({ dataDir: dataDiscord, twin, server, mirror: { home: 'Discord', peerDataDirs: [dataHub] } }),
    startTestBot({ dataDir: dataHub, twin, server, mirror: { home: 'Vocorum', peerDataDirs: [dataDiscord] } }),
  ])
}, 60_000)

afterAll(async () => {
  await Promise.all([discord?.stop(), hub?.stop()])
  await Promise.all([server?.stop(), twin?.stop()])
  fs.rmSync(dataDiscord, { recursive: true, force: true })
  fs.rmSync(dataHub, { recursive: true, force: true })
})

async function start(prompt: string) {
  const result = await send(discord, { channelId: twin.channelId, prompt })
  if (result instanceof Error) throw result
  await waitForFooter({ discord: twin.discord, threadId: result.threadId })
  const sessionId = result.sessionId!
  const hubThread = await waitFor({ label: 'hub thread', timeout: 10_000, check: async () => hub.store.getState().sessionThreads[sessionId] ?? null })
  await waitForFooter({ discord: twin.discord, threadId: hubThread })
  return { sessionId, discordThread: result.threadId, hubThread }
}

const buttons = (message: APIMessage) => (message.components ?? []).flatMap((row) => row.type === ComponentType.ActionRow ? row.components : [])
  .flatMap((item) => item.type === ComponentType.Button && 'custom_id' in item ? [item.custom_id] : [])

async function shown(threadId: string) {
  return waitFor({ label: `buttons in ${threadId}`, timeout: 10_000, check: async () => (await twin.discord.thread(threadId).getMessages()).find((m) => buttons(m).some((id) => id.startsWith('action_button:'))) ?? null })
}

async function closed(threadId: string, messageId: string, label: string) {
  return waitFor({ label: `closed in ${threadId}`, timeout: 10_000, check: async () => {
    const message = (await twin.discord.thread(threadId).getMessages()).find((m) => m.id === messageId)
    return message && buttons(message).length === 0 && message.content.includes(`clicked "${label}"`) ? true : null
  } })
}

const choices = (sessionId: string, bot: BotHandle) => runLockRoute(bot, { route: 'buttons', input: { sessionId, buttons: ['Alpha:blue', 'Beta'] }, signal: AbortSignal.timeout(10_000) })

test('simultaneous Resume picks issue a single synthetic instruction',async()=>{
  const s=await start('ready-marker resume')
  const client=await server.client()
  await client.session.prompt({sessionID:s.sessionId,text:'blocked-marker'})
  const picks=await Promise.all([s.discordThread,s.hubThread].map(channelId=>waitFor({label:'resume control',check:async()=>{
    for(const message of await twin.discord.thread(channelId).getMessages())for(const row of message.components??[])if(row.type===ComponentType.ActionRow)for(const item of row.components)if(item.type===ComponentType.StringSelect && item.custom_id.startsWith('run-resume:'))return {channelId,messageId:message.id,customId:item.custom_id}
  }})))
  await Promise.all(picks.map(pick=>twin.discord.simulateSelectMenu({...pick,userId:TEST_USER_ID,guildId:twin.discord.guildId,values:['deterministic-provider/deterministic-spare']})))
  await waitForFooter({discord:twin.discord,threadId:s.discordThread,count:2})
  const messages=await client.message.list({sessionID:s.sessionId})
  expect(messages.data.filter(m=>m.type==='synthetic' && m.text.includes('Continue the task from where it stopped'))).toHaveLength(1)
},40000)

test('one native question answered on the hub closes both selects and rejects a second reply',async()=>{
  const s=await start('ready-marker question')
  const client=await server.client()
  const form=await client.session.form.create({sessionID:s.sessionId,title:'Which colour?',fields:[{key:'colour',type:'string',required:true,custom:false,options:[{label:'Red',value:'red'},{label:'Blue',value:'blue'}]}]})
  const select=async(thread:string)=>{
    for(const m of await twin.discord.thread(thread).getMessages()) for(const row of m.components??[]) if(row.type===ComponentType.ActionRow) for(const item of row.components) if(item.type===ComponentType.StringSelect && item.custom_id.includes(form.id))return {messageId:m.id,customId:item.custom_id}
  }
  const chosen=await waitFor({label:'form on hub',check:()=>select(s.hubThread)})
  await waitFor({label:'form on Discord',check:()=>select(s.discordThread)})
  await twin.discord.thread(s.hubThread).user(TEST_USER_ID).selectMenu({...chosen,values:['0']})
  await waitFor({label:'both selects gone',check:async()=>!(await select(s.discordThread)) && !(await select(s.hubThread))})
  const ids={sessionID:s.sessionId,formID:form.id}
  await expect(client.session.form.reply({...ids,answer:{colour:'blue'}})).rejects.toBeDefined()
  expect((await client.session.form.get(ids)).state).toMatchObject({status:'answered',answer:{colour:'red'}})
},40000)

test('one permission decision closes both copies',async()=>{
  const s=await start('ready-marker permission')
  const client=await server.client()
  await client.session.prompt({sessionID:s.sessionId,text:'guarded-marker'})
  const find=async(thread:string)=>{
    for(const m of await twin.discord.thread(thread).getMessages())for(const customId of buttons(m))if(customId.startsWith('perm:'))return {messageId:m.id,customId}
  }
  const item=await waitFor({label:'permission on Discord',check:()=>find(s.discordThread)})
  await waitFor({label:'permission on hub',check:()=>find(s.hubThread)})
  await twin.discord.thread(s.discordThread).user(TEST_USER_ID).clickButton(item)
  await waitFor({label:'permission gone on both',check:async()=>!(await find(s.hubThread)) && !(await find(s.discordThread))})
  expect(await client.permission.list({sessionID:s.sessionId})).toHaveLength(0)
},40000)

test('cancel on the other chat reaches the planned sleep on the owner',async()=>{
  const {sessionId}=await start('ready-marker sleep')
  const planned=await createSleep(discord,{sessionId,duration:'2h',reason:'fixture'})
  if(planned instanceof Error)throw planned
  const status=async()=> (await discord.db.query.session_sleeps.findFirst({where:{session_id:sessionId}}))?.status
  expect(await status()).toBe('planned')
  await cancelSleep(hub,sessionId)
  expect(await status()).toBe('cancelled')
},30000)

test('upload in the other chat resolves the owner and dismisses both prompts',async()=>{
  const session=await start('ready-marker upload')
  const waiting=runLockRoute(discord,{route:'upload-request',input:{sessionId:session.sessionId,prompt:'Logo',maxFiles:1},signal:AbortSignal.timeout(20000)})
  const find=async(thread:string)=>(await twin.discord.thread(thread).getMessages()).flatMap(buttons).find(id=>id.startsWith('file_upload_btn:'))
  const id=await waitFor({label:'peer upload button',check:()=>find(session.hubThread)})
  expect(await find(session.discordThread)).toBe(id)
  const url='data:text/plain;base64,bG9nbw=='
  await twin.discord.thread(session.hubThread).user(TEST_USER_ID).submitModal({customId:id.replace('file_upload_btn:','file_upload_modal:'),fields:[],files:[{customId:'files',attachments:[{id:'200000000000009999',filename:'logo.txt',size:4,url,proxy_url:url}]}]})
  const result=await waiting
  if(result instanceof Error) throw result
  const paths=(result.data as {paths?:string[]}).paths
  if(!paths?.length) throw Error('upload did not reach owner')
  expect(fs.readFileSync(paths[0]!,'utf8')).toBe('logo')
  await waitFor({label:'both copies closed',check:async()=>!(await find(session.hubThread)) && !(await find(session.discordThread))})
},30000)

for (const first of ['discord', 'hub'] as const) {
  test(`a click on the ${first} copy runs once and closes both; the other copy's click sends nothing`, async () => {
    const session = await start(`ready-marker ${first}`)
    const shownAt = await choices(session.sessionId, first === 'discord' ? hub : discord)
    if (shownAt instanceof Error) throw shownAt
    const discordCopy = await shown(session.discordThread)
    const hubCopy = await shown(session.hubThread)
    const [clicked, stale] = first === 'discord'
      ? [{ thread: session.discordThread, message: discordCopy }, { thread: session.hubThread, message: hubCopy }]
      : [{ thread: session.hubThread, message: hubCopy }, { thread: session.discordThread, message: discordCopy }]

    await twin.discord.thread(clicked.thread).user(TEST_USER_ID).clickButton({ messageId: clicked.message.id, customId: buttons(clicked.message)[0]! })
    await waitForFooter({ discord: twin.discord, threadId: session.discordThread, count: 2 })
    await closed(clicked.thread, clicked.message.id, 'Alpha')
    await closed(stale.thread, stale.message.id, 'Alpha')

    // The other copy's buttons were still on screen: its click is refused and nothing reaches the session.
    await twin.discord.thread(stale.thread).user(TEST_USER_ID).clickButton({ messageId: stale.message.id, customId: buttons(stale.message)[1]! }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const text = await twin.discord.thread(session.discordThread).text()
    expect(text.match(/Choice noted\./g)?.length).toBe(1)
    expect(text).not.toContain('User clicked: Beta')
  }, 60_000)
}
