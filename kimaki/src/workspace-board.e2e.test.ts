// Both bot processes, OpenCode and both transports are fixtures. No warmup prompt.
// Setting VOCORUM_BOARD_TEST_SOURCE replaces the second twin with the hub team's consumer.
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Routes, type APIMessage } from 'discord.js'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { openDb } from './db.ts'
import type { BotHandle } from './main.ts'
import { thread_sessions, workspace_boards } from './schema.ts'
import { eq } from 'drizzle-orm'
import { boardReceiver } from './test/board-receiver.ts'
import { BOARD_LIMIT } from './board-document.ts'
import { TEST_USER_ID, freePort, seedProjectChannel, scriptedTurn, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, type OpencodeTestServer, type TestTwin } from './test/harness.ts'

let server: OpencodeTestServer, source: TestTwin, peer: Awaited<ReturnType<typeof boardReceiver>>, a: BotHandle, b: BotHandle
const dirs = [tempDataDir(), tempDataDir()] as const
const threads = ['200000000000003201','200000000000003202','200000000000003203','200000000000003204','200000000000003205','200000000000003206','200000000000003207'] as const
const sessions: string[] = []
const title = 'Greenhouse check', markdown = '## Now\nFour seed trays are labelled.'
const fixture = () => fs.readFile(new URL('./fixtures/workspace-board/board.panel.md', import.meta.url), 'utf8')
const startPeer = (lockPort: number) => startTestBot({ twin: peer, dataDir: dirs[1], server, lockPort, mirror: { home: 'Vocorum', peerDataDirs: [dirs[0]] }, schedulerIntervalMs: null })

beforeAll(async () => {
  server = await startOpencodeTestServer({ todos: true })
  source = await startTwin({ gateway: false })
  peer = await boardReceiver(source.channelId, [...threads])
  const ports = [await freePort(), await freePort()] as const
  const client = await server.client()
  for (const [i, id] of threads.entries()) {
    await source.discord.prisma.channel.create({ data: { id, guildId: source.discord.guildId, parentId: source.channelId, type: 11, name: 'greenhouse' } })
    const owner = i === 2 ? 1 : 0
    const s = await client.session.create({ location: { directory: server.projectDirectory }, title: `Fixture ${i}`, metadata: { kimaki: { threadId: id, channelId: source.channelId, dataDir: dirs[owner], lockPort: ports[owner] } } })
    sessions.push(s.id)
  }
  for (const [dataDir, guildId] of [[dirs[0],source.discord.guildId],[dirs[1],peer.guildId]] as const) {
    await seedProjectChannel({ dataDir, guildId, channelId: source.channelId, directory: server.projectDirectory })
    const opened = await openDb({ dataDir, migrate: false }); if (opened instanceof Error) throw opened
    for (const [i, id] of threads.entries()) await opened.db.insert(thread_sessions).values({ thread_id: id, session_id: sessions[i]! })
    opened.close()
  }
  a = await startTestBot({ twin: source, server, dataDir: dirs[0], lockPort: ports[0], mirror: { home: 'Discord', peerDataDirs: [dirs[1]] }, schedulerIntervalMs: null })
  b = await startPeer(ports[1])
  for (const id of threads) for (const bot of [a,b]) await bot.discord.rest.post(Routes.channelMessages(id), { body: { content: 'Greenhouse fixture opened.' } })
}, 90_000)

afterAll(async () => {
  await Promise.allSettled([a?.stop(),b?.stop()]); await Promise.allSettled([source?.stop(),peer?.stop(),server?.stop()])
  await Promise.all(dirs.map(d => fs.rm(d, { recursive: true, force: true })))
})

async function lock(bot: BotHandle, route: string, input: unknown) {
  const auth = await fs.readFile(path.join(bot.dataDir, 'lock-token'), 'utf8')
  const r = await fetch(`http://127.0.0.1:${bot.lockPort}/kimaki/${route}`, { method:'POST', headers:{ authorization:`Bearer ${auth}`, 'content-type':'application/json' }, body:JSON.stringify(input) })
  return { status: r.status, body: await r.json() as { v: number; changed: boolean; messageId: string; peersPending: number; error?: string } }
}
function cmd(bot: BotHandle, id: string, ...args: string[]) {
  return promisify(execFile)(process.execPath, [path.resolve('dist/cli.js'),'panel',...args,'--session',id], { timeout: 45_000,
    env: { ...process.env, OPENCODE_SESSION_ID: '', KIMAKI_DATA_DIR:bot.dataDir, KIMAKI_LOCK_PORT:String(bot.lockPort) } }).then(r => JSON.parse(r.stdout))
}
async function carriers(bot: BotHandle, thread: string) {
  const messages = await bot.discord.rest.get(Routes.channelMessages(thread)) as APIMessage[]
  return messages.filter(m => m.attachments.some(f => f.filename === 'board.panel.md'))
}
async function bytes(m: APIMessage) {
  const url = new URL(m.attachments[0]!.url)
  if (url.protocol !== 'data:' && (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')) throw new Error('Fixture expected a local attachment')
  if (url.protocol === 'http:' && url.origin !== new URL(peer.discord.restUrl).origin) throw new Error('Unexpected attachment origin')
  const headers = url.protocol === 'http:' ? { authorization: `Bot ${peer.discord.botToken}` } : undefined
  const r = await fetch(url, { redirect:'error', headers }); expect(r.status).toBe(200); return r.text()
}
const author = { slot:'board', op:'set', title, markdown }

test('the built CLI creates one native attachment per peer, updates it in place and clears it without a turn', async () => {
  const id = threads[0], session = sessions[0]!, before = server.model.requests.length
  const first = await cmd(a, session, 'set','board','--title',title,'--markdown',markdown)
  expect(first).toMatchObject({ v:1, peersPending:0 })
  const [ma] = await carriers(a,id), [mb] = await carriers(b,id)
  expect([ma!.content, mb!.content]).toMatchInlineSnapshot(`
    [
      "Board updated · Greenhouse check",
      "Board updated · Greenhouse check",
    ]
  `)
  for (const [m,bot] of [[ma!,a],[mb!,b]] as const) {
    expect(m.author.id).toBe(bot.discord.user!.id); expect(m.attachments).toHaveLength(1)
    expect(await bytes(m)).toBe(await fixture())
  }
  expect(ma!.pinned).toBe(true); if (peer.view) expect(mb!.pinned).toBe(false)
  const next = markdown.replace('Four','Five'), edit = { ...author, sessionId:session, markdown:next }
  const simultaneous = await Promise.all([lock(a,'panel',edit),lock(a,'panel',edit)])
  expect(simultaneous.map(r => r.body.v)).toEqual([2,2]); expect(simultaneous.map(r => r.body.changed).sort()).toEqual([false,true])
  for (const [bot,old] of [[a,ma!],[b,mb!]] as const) {
    const rows = await carriers(bot,id); expect(rows).toHaveLength(1); expect(rows[0]!.id).toBe(old.id)
    expect(rows[0]!.attachments[0]!.id).not.toBe(old.attachments[0]!.id); expect(await bytes(rows[0]!)).toContain('v: 2\n---\n'+next)
  }
  if (peer.view) {
    const snapshot = await peer.view(id); expect(snapshot).toMatchObject({ machine:'greenhouse-fixture', message_id:mb!.id }); expect(snapshot?.versions.map(v => v.v)).toEqual([1,2])
  }
  // Deletion is the only condition that allows replacement with another carrier.
  await a.discord.rest.delete(Routes.channelMessage(id, ma!.id)); const retry = (await lock(a,'panel',edit)).body
  expect(retry).toMatchObject({ v:2, changed:false, peersPending:0 }); expect(retry.messageId).not.toBe(ma!.id)
  expect((await carriers(b,id))[0]!.id).toBe(mb!.id)
  expect(await cmd(a,id,'clear','board')).toMatchObject({ v:3, messageId:null, peersPending:0 })
  expect(await carriers(a,id)).toHaveLength(0); expect(await carriers(b,id)).toHaveLength(0)
  if (peer.view) expect(await peer.view(id)).toBeNull()
  expect(await cmd(a,id,'clear','board')).toMatchObject({ v:3, changed:false })
  expect((await lock(a,'panel',{...author, sessionId:session})).body).toMatchObject({ v:4, peersPending:0 })
  expect((await (await server.client()).message.list({ sessionID:session })).data).toHaveLength(0); expect(server.model.requests.length).toBe(before)
}, 60_000)

test('binding is explicit, coalesces actual atomic saves, and revalidates a swapped file', async () => {
  const id = threads[1], session = sessions[1]!, file = path.join(server.projectDirectory,'public-brief.md')
  await fs.writeFile(file,markdown); expect(await carriers(a,id)).toEqual([])
  expect(await cmd(a,id,'bind','board','public-brief.md','--title',title)).toMatchObject({v:1,peersPending:0})
  for (const n of ['1','2','3']) { await fs.writeFile(file+'.tmp',`Batch ${n}`); await fs.rename(file+'.tmp',file) }
  await expect.poll(async () => bytes((await carriers(b,id))[0]!), { timeout:16_000,interval:250 }).toContain('v: 2\n---\nBatch 3')
  const other = path.join(server.root,'unshared.md'); await fs.writeFile(other,'Private fixture sentence'); await fs.unlink(file); await fs.symlink(other,file)
  await sleep(10_500)
  expect(await bytes((await carriers(a,id))[0]!)).toContain('v: 2\n---\nBatch 3'); expect(await bytes((await carriers(b,id))[0]!)).not.toContain('Private fixture sentence')
  expect((await lock(a,'panel.pull',{sessionId:session})).body).toEqual({v:2,doc:{title,markdown:'Batch 3'}})
  expect((await (await server.client()).message.list({ sessionID:session })).data).toHaveLength(0)
}, 40_000)

test('only the owning root publishes, locked threads remain read-only, and a missed peer can retry the same version', async () => {
  const id = threads[2], session = sessions[2]!, edit = { ...author, sessionId:session }
  expect((await lock(a,'panel',edit)).status).toBe(400)
  expect((await lock(b,'panel',{ ...edit, callerSessionId:sessions[0] })).status).toBe(400)
  expect((await lock(b,'panel',{ ...edit, threadId:threads[0] })).status).toBe(400)
  expect((await lock(a,'panel.copy',{ sessionId:session, doc:{title,markdown} })).status).toBe(400)
  await b.discord.rest.patch(Routes.channel(id),{body:{locked:true}})
  expect((await lock(b,'panel',edit)).status).toBe(400)
  await b.discord.rest.patch(Routes.channel(id),{body:{locked:false}})
  // Unavailable only inside this disposable pair.
  const port = path.join(dirs[0],'lock-port'); await fs.rename(port,port+'.away')
  try { expect((await lock(b,'panel',edit)).body).toMatchObject({v:1,peersPending:1,notes:['Peer copy: the peer Kimaki did not answer.']}) } finally { await fs.rename(port+'.away',port) }
  expect(await carriers(a,id)).toHaveLength(0)
  expect((await lock(b,'panel',edit)).body).toMatchObject({v:1,changed:false,peersPending:0})
  expect((await carriers(a,id))[0]!.pinned).toBe(true); expect(await bytes((await carriers(b,id))[0]!)).toBe(await fixture())
  const p = b.lockPort; await b.stop(); b = await startPeer(p)
  expect((await lock(b,'panel',edit)).body).toMatchObject({v:1,changed:false,peersPending:0})
  expect((await (await server.client()).message.list({ sessionID:session })).data).toHaveLength(0)
}, 50_000)

test('the registered tool and opted-in native todo list publish inside their existing deterministic turn', async () => {
  const id = threads[3], session = sessions[3]!, marker = 'greenhouse tool fixture'
  server.model.matchers.push(...scriptedTurn({ marker, steps:[
    {id:'call_greenhouse_publish',tool:'kimaki_panel',input:{slot:'board',title,markdown,todos:true,tests:true}},
    {id:'call_greenhouse_todo',tool:'todowrite',input:{todos:[{content:'Label pots',status:'completed',priority:'medium'},{content:'Water trays',status:'pending',priority:'low'}]}},
    {id:'call_greenhouse_tests',tool:'shell',input:{command:"printf ' FAIL  trays.test.ts > waters every tray\\nAssertionError: expected 3 to be 4\\n      Tests  1 failed | 2 passed (3)\\n' # vitest",description:'Run the tray tests'}},
  ],finalText:'Greenhouse ready.' }))
  const client = await server.client()
  await client.session.prompt({sessionID:session,text:marker})
  await client.session.wait({sessionID:session})
  const todo = (await client.message.list({sessionID:session})).data.flatMap(m=>m.type==='assistant' ? m.content : []).find(p=>p.type==='tool' && p.name==='todowrite')
  if (todo?.type==='tool' && todo.state.status==='error') throw Error(JSON.stringify(todo.state.error))
  expect(todo).toMatchObject({state:{status:'completed'}})
  await expect.poll(async () => (await carriers(b,id)).length, {timeout:15_000}).toBe(1)
  expect(await bytes((await carriers(a,id))[0]!)).toBe(await fixture())
  await expect.poll(async () => (await client.message.list({sessionID:session})).data.some(m => m.type==='assistant' && m.content.some(p => p.type==='text' && p.text.includes('Greenhouse ready.'))), {timeout:10_000}).toBe(true)
  await expect.poll(async () => bytes((await carriers(b,id))[0]!), {timeout:17_000,interval:250}).toContain('## Steps\n```board:steps\n{"id":"steps","items":[{"label":"Label pots","outcome":"done"},{"label":"Water trays","outcome":"pending"}]}\n```')
  await expect.poll(async () => bytes((await carriers(b,id))[0]!), {timeout:17_000,interval:250}).toContain('## Tests\n```board:tests\n{"id":"tests","passed":2,"failed":1,"skipped":0,"command":"printf \' FAIL trays.test.ts > waters every tray\\\\nAssertionError: expected 3 to be 4\\\\n Tests 1 failed | 2 passed (3)\\\\n\' # vitest","failures":[{"name":"trays.test.ts > waters every tray","message":"AssertionError: expected 3 to be 4"}]}\n```')
  expect((await client.message.list({sessionID:session})).data.filter(m => m.type==='user')).toHaveLength(1)
}, 35_000)

test('a lost successful create receipt is recovered without a second POST or another edit', async () => {
  const id = threads[4], edit = { ...author, sessionId:sessions[4] }
  const post = a.discord.rest.post.bind(a.discord.rest)
  const intercept = vi.spyOn(a.discord.rest,'post').mockImplementation(async (url, options) => {
    const result = await post(url,options)
    if (url === Routes.channelMessages(id)) throw new Error('Fixture dropped acknowledgement')
    return result
  })
  try { expect((await lock(a,'panel',edit)).status).toBe(400) } finally { intercept.mockRestore() }
  expect((await lock(a,'panel.pull',{sessionId:sessions[4]})).status).toBe(400)
  const [sent] = await carriers(a,id); expect(String(sent!.nonce).length).toBeLessThanOrEqual(25)
  expect((await lock(a,'panel',edit)).body).toMatchObject({v:1,messageId:sent!.id,changed:false,peersPending:0})
  const repaired = await carriers(a,id); expect(repaired).toHaveLength(1); expect(repaired[0]!.edited_timestamp).toBeNull()
  expect(await bytes((await carriers(b,id))[0]!)).toBe(await fixture())
})

test('a peer copy whose earlier creation is long lost posts anew instead of refusing', async () => {
  const id = threads[4], edit = { ...author, sessionId:sessions[4] }
  // The hub copy remembers a creation from two days ago that never landed.
  for (const m of await carriers(b,id)) await b.discord.rest.delete(Routes.channelMessage(id, m.id))
  const old = `${(Date.now() - 2 * 86_400_000).toString(36)}.${'0'.repeat(16)}`
  await b.db.update(workspace_boards).set({ message_id:null, applied:0, create_nonce:old, create_version:1 }).where(eq(workspace_boards.thread_id,id))
  // More than a page of later talk, so the old creation cannot be looked up any more.
  const twin = (peer.discord as { prisma?: TestTwin['discord']['prisma'] }).prisma
  if (twin) for (let i = 0; i < 101; i++) {
    const snowflake = ((BigInt(Date.now() - 1_420_070_400_000) << 22n) + BigInt(i)).toString()
    await twin.message.create({ data: { id:snowflake, channelId:id, authorId:peer.discord.botUserId, content:`chatter ${i}`, type:0, embeds:'[]', attachments:'[]' } })
  }
  const published = (await lock(a,'panel',{ ...edit, markdown:'## Now\nA long-lost carrier is replaced.' })).body
  expect(published).toMatchObject({ peersPending:0 })
  await expect.poll(async () => (await carriers(b,id)).length).toBe(1)
  expect(await Promise.all((await carriers(b,id)).map(bytes))).toContainEqual(expect.stringContaining('A long-lost carrier is replaced.'))
})

test('a Board of exactly the cap round trips; oversized and non-panel file commands cannot publish', async () => {
  const id = threads[5], set = { ...author, sessionId:sessions[5] }
  expect((await lock(a,'upload',{id, files:[{path:path.join(server.projectDirectory,'unused'),name:'board.panel.md'}]})).body.error).toContain('reserved')
  expect((await lock(a,'send',{threadId:id,prompt:'ordinary fixture',files:[{name:'board.panel.md',uri:'file:///unused'}]})).body.error).toContain('reserved')
  expect(await carriers(a,id)).toHaveLength(0)
  const room = BOARD_LIMIT - Buffer.byteLength(await fixture()), body = markdown+'é'.repeat(Math.floor(room/2))+'x'.repeat(room%2)
  expect((await lock(a,'panel',{...set,markdown:body+'x'})).status).toBe(400)
  expect((await lock(a,'panel',{...set,markdown:body})).body).toMatchObject({v:1,peersPending:0})
  for (const bot of [a,b]) expect(Buffer.byteLength(await bytes((await carriers(bot,id))[0]!))).toBe(BOARD_LIMIT)
})

test('an actions choice sends its text as the person\'s next message once, from either transport; a now step goes live on the hub', async () => {
  const id = threads[6], session = sessions[6]!
  const actions = '```board:actions\n{"id":"ask","prompt":"Ship the trays?","options":[{"id":"ship","label":"Ship","send":"Ship the trays now.","style":"primary"},{"id":"wait","label":"Not yet","send":"Wait with the trays."}]}\n```'
  const now = '```board:step\n{"id":"now","label":"Waiting","state":"pending"}\n```'
  server.model.matchers.push({ id:'ship-reply', priority:500, when:{ latestUserTextIncludes:'Ship the trays now.' }, then:{ parts:[{ type:'text-start', id:'t' },{ type:'text-delta', id:'t', delta:'Shipping.' },{ type:'text-end', id:'t' },{ type:'finish', finishReason:'stop', usage:{ inputTokens:1, outputTokens:1, totalTokens:2 } }] } })
  const published = await lock(a,'panel',{ ...author, sessionId:session, markdown:`${markdown}\n${now}\n${actions}`, open:true })
  expect(published.body).toMatchObject({ v:1, peersPending:0 })
  const [carrier] = await carriers(a,id)
  // Discord gets the same choices as real buttons on the carrier, and the open field in the header.
  expect(carrier!.components?.flatMap(row => 'components' in row ? row.components.map(c => 'custom_id' in c ? c.custom_id : null) : [])).toEqual(['board:1:ask:ship','board:1:ask:wait'])
  expect(await bytes(carrier!)).toContain('v: 1\nopen: true\nactions: 2\n---\n')
  const users = async () => (await (await server.client()).message.list({ sessionID:session })).data.filter(m => m.type === 'user')
  if (!peer.view) {
    // A click on the hub copy reaches the hub bot, which hands it to the owner.
    const [copy] = await carriers(b,id)
    await (peer.discord as typeof source.discord).thread(id).user(TEST_USER_ID).clickButton({ messageId:copy!.id, customId:'board:1:ask:ship' })
  } else {
    await source.discord.thread(id).user(TEST_USER_ID).clickButton({ messageId:carrier!.id, customId:'board:1:ask:ship' })
  }
  await expect.poll(async () => (await users()).some(m => JSON.stringify(m).includes('Ship the trays now.')), { timeout:15_000 }).toBe(true)
  // A versioned id for another version is refused; the current version's id is the same choice.
  await source.discord.thread(id).user(TEST_USER_ID).clickButton({ messageId:carrier!.id, customId:'board:2:ask:wait' })
  await source.discord.thread(id).user(TEST_USER_ID).clickButton({ messageId:carrier!.id, customId:'board:1:ask:wait' })
  // The first choice of this version wins: a second click, here on Discord, is refused.
  await source.discord.thread(id).user(TEST_USER_ID).clickButton({ messageId:carrier!.id, customId:'board:ask:wait' })
  await sleep(1_500)
  expect((await users()).length).toBe(1)
  if (peer.view) {
    // The finished turn moved the live step on the hub, without a new version.
    await expect.poll(async () => (await peer.view!(id) as unknown as { live?: { blocks: Record<string, string> } } | null)?.live?.blocks['now'] ?? '', { timeout:10_000 }).toContain('Finished this turn')
    expect((await peer.view(id))!.versions.map(v => v.v)).toEqual([1])
  }
}, 45_000)
