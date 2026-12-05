// Fork: queued and forked sends against a real Vocorum hub (agent-queues), from a local source
// checkout in VOCORUM_BOARD_TEST_SOURCE (scripts/check-workspace-board.sh). Skipped without one.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DeterministicMatcher } from 'opencode-deterministic-provider'
import { tsImport } from 'tsx/esm/api'
import { afterAll, beforeAll, expect, test } from 'vitest'

import type { BotHandle } from './main.ts'
import { runLockRoute } from './lock-routes.ts'
import { scriptedTurn, seedProjectChannel, slowTextMatcher, startOpencodeTestServer, startTestBot, tempDataDir, textParts, waitFor, warmUp, type OpencodeTestServer } from './test/harness.ts'

const source = process.env['VOCORUM_BOARD_TEST_SOURCE']
const reply = (marker: string, text: string): DeterministicMatcher => ({ id: marker, priority: 50, when: { latestUserTextIncludes: marker }, then: { parts: textParts(text) } })
const thinking: DeterministicMatcher = { id: 'live-thinking', priority: 500, when: { latestUserTextIncludes: 'ponder-marker' }, then: { parts: [{ type: 'reasoning-start', id: 'r1' }, { type: 'reasoning-delta', id: 'r1', delta: '**Weighing the pears**\n\n' }, { type: 'reasoning-delta', id: 'r1', delta: 'Counting the crates first.' }, { type: 'reasoning-end', id: 'r1' }, { type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: 'pondered ok' }, { type: 'text-end', id: 't1' }], partDelaysMs: [0, 0, 1_500, 3_000, 0, 0, 0] } }
const matchers = [thinking, slowTextMatcher({ marker: 'slow-marker', text: 'slow-done', delayMs: 4_000 }), reply('apple-marker', 'apple ok'), reply('pear-marker', 'pear ok'), reply('fig-marker', 'fig ok'), reply('long-marker', Array.from({ length: 120 }, (_, i) => `Paragraph ${i} of a long answer that Discord would split.`).join('\n\n'))]
const machine = 'queue-fixture'

let temp: any, owner: any, server: OpencodeTestServer, bot: BotHandle | undefined
const dataDir = tempDataDir()

beforeAll(async () => {
  if (!source) return
  const { startTestHub, pairedDevice } = await tsImport(pathToFileURL(path.join(source, 'tests/helpers.ts')).href, import.meta.url)
  temp = await startTestHub({ extensions: [] })
  // With a private address, as the live hub has: Workspace sites need one (a port each from its range).
  const { initHub } = await tsImport(pathToFileURL(path.join(source, 'src/config.ts')).href, import.meta.url)
  const { Hub } = await tsImport(pathToFileURL(path.join(source, 'src/hub.ts')).href, import.meta.url)
  await temp.hub.stop()
  const siteFirst = 47_000 + Math.floor(Math.random() * 400) * 2
  temp.config = initHub(temp.paths, { privateListener: { address: '127.0.0.1', port: 0, httpPort: null, names: ['hub.home.arpa'], allowedCidrs: ['127.0.0.0/8'], sitePorts: [siteFirst, siteFirst + 2] } })
  temp.hub = new Hub({ paths: temp.paths, config: temp.config, port: 0, webDir: `${temp.paths.root}/web`, extensions: [] })
  await temp.hub.start()
  const { hub, config } = temp
  const cred = await hub.store.addBot(machine); await hub.reload()
  owner = await pairedDevice(hub)
  await hub.twin.prisma.channel.create({ data: { id: '300000000000000001', type: 4, guildId: config.guildId, name: `Kimaki ${machine}` } })
  await hub.twin.prisma.channel.create({ data: { id: '300000000000000002', type: 0, guildId: config.guildId, parentId: '300000000000000001', name: 'sample-project' } })
  server = await startOpencodeTestServer({ matchers })
  await seedProjectChannel({ dataDir, channelId: '300000000000000002', guildId: String(config.guildId), directory: server.projectDirectory })
  await warmUp({ server })
  bot = await startTestBot({ dataDir, server, twin: { discord: { restUrl: `${hub.localUrl}/api`, botUserId: String(config.botUserId), botToken: `${cred.clientId}:${cred.secret}` } } })
}, 180_000)

afterAll(async () => {
  await bot?.stop()
  await server?.stop()
  await temp?.cleanup()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test.skipIf(!source)('queue, move first, remove and fork through the hub', async () => {
  const { hub } = temp
  const send = (channel: string, json: Record<string, unknown>) => owner.json(`/client/channels/${channel}/messages`, { method: 'POST', json })
  const extra = async (id: string) => { const m = await hub.twin.prisma.message.findUniqueOrThrow({ where: { id } }); return m.extra ? JSON.parse(m.extra) : {} }
  const texts = async (channel: string) => (await hub.twin.prisma.message.findMany({ where: { channelId: channel } })).map((m: any) => m.content).join('\n')
  const act = (thread: string, item: string, action: string) => owner.json(`/client/threads/${thread}/queue/actions`, { method: 'POST', json: { item, action } })

  await send('300000000000000002', { content: 'Busy slow-marker' })
  const thread = (await waitFor({ label: 'thread', timeout: 15_000, check: async () => (await hub.twin.prisma.channel.findFirst({ where: { parentId: '300000000000000002', type: 11 } })) })).id as string
  await waitFor({ label: 'run started', timeout: 15_000, check: async () => (await texts(thread)).includes('*using ') || null })
  await waitFor({ label: 'send choice offered', check: async () => hub.sessions.summaryOf(thread)?.sendChoice === true || null })

  const apple = await send(thread, { content: 'apple-marker', delivery: 'queue' })
  const pear = await send(thread, { content: 'pear-marker', delivery: 'queue' })
  const listed = await waitFor({ label: 'both listed', check: async () => { const q = await owner.json(`/client/threads/${thread}/queue`); return q.items?.length === 2 && q.vouched ? q : null } })
  expect(listed.items.map((i: any) => i.messageId)).toEqual([apple.id, pear.id])

  expect(await act(thread, `m${pear.id}`, 'first')).toEqual({ custom_id: `queue:first:m${pear.id}`, result: 'done' })
  await waitFor({ label: 'pear first', check: async () => (await owner.json(`/client/threads/${thread}/queue`)).items?.[0]?.messageId === pear.id || null })
  expect(await act(thread, `m${apple.id}`, 'remove')).toEqual({ custom_id: `queue:remove:m${apple.id}`, result: 'done' })
  await waitFor({ label: 'apple removed', check: async () => (await extra(apple.id)).delivery_outcome === 'removed' || null })
  await waitFor({ label: 'pear delivered', timeout: 20_000, check: async () => (await extra(pear.id)).delivery_outcome === 'delivered' || null })
  // Once delivered it is out of the list, so the hub refuses the action itself.
  const late = await owner.fetch(`/client/threads/${thread}/queue/actions`, { method: 'POST', json: { item: `m${pear.id}`, action: 'remove' } })
  expect([late.status, (await late.json()).reason]).toEqual([404, 'gone'])

  const fig = await send(thread, { content: 'fig-marker', delivery: 'fork' })
  const forked = await waitFor({ label: 'fork thread reported', timeout: 20_000, check: async () => { const e = await extra(fig.id); return e.fork_thread ? e : null } })
  expect(forked).toMatchObject({ delivery: 'fork', delivery_outcome: 'delivered' })
  await waitFor({ label: 'fork answered', timeout: 20_000, check: async () => (await texts(forked.fork_thread)).includes('fig ok') || null })
})

test.skipIf(!source)('a long reply reaches the hub as one message, not 2000-character pieces', async () => {
  const { hub } = temp
  const send = (channel: string, json: Record<string, unknown>) => owner.json(`/client/channels/${channel}/messages`, { method: 'POST', json })
  await send('300000000000000002', { content: 'Write long-marker' })
  // waitFor stops at 10 s; the run needs its own thread and turn first.
  let long: any = null
  for (const end = Date.now() + 40_000; !long && Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    long = await hub.twin.prisma.message.findFirst({ where: { content: { contains: 'Paragraph 119' } } })
  }
  expect(long).not.toBeNull()
  const pieces = await hub.twin.prisma.message.count({ where: { channelId: long.channelId, content: { contains: 'Paragraph' } } })
  expect(pieces).toBe(1)
  expect(long.content.length).toBeGreaterThan(4000)
  expect(long.content).toContain('Paragraph 0 of')
})

test.skipIf(!source)('the reasoning streams to the hub live while the model thinks, and clears when the run ends', async () => {
  const { hub } = temp
  await owner.json('/client/channels/300000000000000002/messages', { method: 'POST', json: { content: 'Please ponder-marker' } })
  let thread: string | null = null, seen: any = null
  for (const end = Date.now() + 30_000; !seen && Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
    const m = await hub.twin.prisma.message.findFirst({ where: { content: 'Please ponder-marker' } })
    const t = m && (await hub.twin.prisma.channel.findFirst({ where: { id: m.channelId } }))
    thread = t?.type === 11 ? t.id : (await hub.twin.prisma.channel.findFirst({ where: { parentId: '300000000000000002', type: 11 }, orderBy: { id: 'desc' } }))?.id ?? null
    if (!thread) continue
    const live = await owner.json(`/client/threads/${thread}/live`).catch(() => null)
    if (live?.reasoning?.text?.includes('Counting the crates')) seen = live
  }
  expect(seen?.reasoning?.text).toBe('**Weighing the pears**\n\nCounting the crates first.')
  let ended = false
  for (const end = Date.now() + 30_000; !ended && Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    const live = await owner.json(`/client/threads/${thread}/live`).catch(() => null)
    ended = !live?.run
  }
  expect(ended).toBe(true)
})

test.skipIf(!source)('thread names: first titles from before the hub kept them, the role line and a routine mark', async () => {
  const { hub } = temp
  const { firstTitles, sendFirstTitles, putThreadMeta, markRoutineThread } = await import('./hub-threads.ts')
  await owner.json('/client/channels/300000000000000002/messages', { method: 'POST', json: { content: 'Count the   crates fig-marker' } })
  const thread = (await waitFor({ label: 'fig thread', timeout: 20_000, check: async () => (await hub.twin.prisma.channel.findFirst({ where: { parentId: '300000000000000002', type: 11, name: 'Count the crates fig-marker' } })) })).id as string
  await waitFor({ label: 'fig reply', timeout: 30_000, check: async () => (await hub.twin.prisma.message.findFirst({ where: { channelId: thread, content: { contains: 'fig ok' } } })) })
  const state = async () => ((await owner.json('/client/state')) as { threads: any[] }).threads.find((t) => t.id === thread)
  // As if the thread was named and renamed before the hub kept titles.
  await owner.json(`/client/channels/${thread}`, { method: 'PATCH', json: { name: 'Crates Counter' } })
  await hub.store.db.execute({ sql: 'DELETE FROM thread_titles WHERE thread = ?', args: [thread] })
  await hub.threadNames.start()
  expect((await state()).original_title).toBeNull()

  const found = await firstTitles(bot!)
  if (found instanceof Error) throw found
  expect(found.titles.find((t) => t.thread === thread)).toMatchObject({ name: 'Count the crates fig-marker' })
  const sent = await sendFirstTitles(bot!, found.titles)
  if (sent instanceof Error) throw sent
  expect(sent.added).toBeGreaterThanOrEqual(1)
  expect((await state()).original_title).toBe('Count the crates fig-marker')
  // Once only: a second run adds nothing.
  expect(await sendFirstTitles(bot!, found.titles)).toEqual({ added: 0 })

  expect(await putThreadMeta(bot!, thread, { role_line: 'Counts   the crates' })).toMatchObject({ role_line: 'Counts the crates' })
  expect((await state()).role_line).toBe('Counts the crates')
  expect(await putThreadMeta(bot!, thread, { role_line: null })).toMatchObject({ role_line: null })

  // A role typed on a device (not through the bot) shows in the bot's directory of agents.
  await owner.json(`/client/channels/${thread}`, { method: 'PATCH', json: { role_line: 'Counts crates for the shop' } })
  const listed = (await runLockRoute(bot!, { route: 'agents.list', input: {}, signal: new AbortController().signal })) as { data: { agents: Array<{ thread: string; role: string | null; url: string | null }> } }
  expect(listed.data.agents.find((agent) => agent.thread === thread)).toMatchObject({ role: 'Counts crates for the shop', url: null })
  await owner.json(`/client/channels/${thread}`, { method: 'PATCH', json: { role_line: null } })

  await markRoutineThread(bot!, thread)
  await waitFor({ label: 'routine lifecycle', timeout: 15_000, check: async () => (await state()).lifecycle === 'routine' || null })

  // A new session title (set on the other chat, or with `kimaki session title` elsewhere): the hub's thread follows, and keeps the old name.
  await (await server.client()).session.update({ sessionID: bot!.store.getState().roots[thread]!, title: 'Crates   Counting Manager' })
  await waitFor({ label: 'the hub thread renamed', timeout: 15_000, check: async () => (await state()).name === 'Crates Counting Manager' || null })
  expect((await state()).title_history.map((title: any) => title.name)).toEqual(['Count the crates fig-marker', 'Crates Counting Manager'])
  expect((await state()).original_title).toBe('Count the crates fig-marker')
}, 120_000)

test.skipIf(!source)('workspace items: a page is published, gets a version only when it changes, is refused with a secret, and is closed', async () => {
  const { hub } = temp
  await owner.json('/client/channels/300000000000000002/messages', { method: 'POST', json: { content: 'Chart the pears pear-marker' } })
  const thread = (await waitFor({ label: 'pear thread', timeout: 20_000, check: async () => (await hub.twin.prisma.channel.findFirst({ where: { parentId: '300000000000000002', type: 11, name: 'Chart the pears pear-marker' } })) })).id as string
  await waitFor({ label: 'pear reply', timeout: 30_000, check: async () => (await hub.twin.prisma.message.findFirst({ where: { channelId: thread, content: { contains: 'pear ok' } } })) })
  const page = path.join(server.projectDirectory, 'dash.html')
  const items = async () => ((await owner.json(`/client/threads/${thread}/workspace`)) as { items: any[] }).items
  const change = (input: Record<string, unknown>) => bot!.features.items.change(bot!, { id: 'pear-dash', threadId: thread, ...input } as never)

  fs.writeFileSync(page, '<h1>Pears</h1>')
  expect(await change({ op: 'put', file: 'dash.html', title: 'Pear dashboard' })).toMatchObject({ id: 'pear-dash', v: 1 })
  expect(await items()).toMatchObject([{ id: 'pear-dash', kind: 'html', title: 'Pear dashboard', v: 1 }])
  // The same bytes again (a page saved without a change): nothing is sent.
  expect(await change({ op: 'put', file: 'dash.html' })).toEqual({ id: 'pear-dash', v: 1, unchanged: true })
  fs.writeFileSync(page, '<h1>Pears, counted</h1>')
  expect(await change({ op: 'put', file: 'dash.html' })).toMatchObject({ v: 2 })
  const second = (await items())[0]
  expect(second).toMatchObject({ v: 2, title: 'Pear dashboard' })
  // The reader gets exactly what was written.
  const url = second.versions.find((version: any) => version.v === 2).url as string
  expect(await (await fetch(new URL(url, hub.localUrl))).text()).toBe('<h1>Pears, counted</h1>')

  // Asking him to look at what is already there adds no version, with or without the file.
  expect(await change({ op: 'show' })).toEqual({ id: 'pear-dash', v: 2, shown: true })
  expect(await change({ op: 'put', file: 'dash.html', show: true })).toEqual({ id: 'pear-dash', v: 2, shown: true, unchanged: true })
  expect((await items())[0].versions).toHaveLength(2)
  expect(await change({ op: 'show', id: 'never-published' })).toBeInstanceOf(Error)

  // After a restart of the bot (nothing in memory) the same file is still not a new version.
  const { createWorkspaceItems } = await import('./workspace-items.ts')
  expect(await createWorkspaceItems().change(bot!, { op: 'put', id: 'pear-dash', threadId: thread, file: 'dash.html' } as never)).toEqual({ id: 'pear-dash', v: 2, unchanged: true })
  expect((await items())[0].versions).toHaveLength(2)
  expect(fs.statSync(path.join(bot!.dataDir, 'workspace-sent.json')).mode & 0o777).toBe(0o600)

  // A pasted key: refused here, whole, and the hub keeps the version it had.
  fs.writeFileSync(page, `<script>const key = "${['sk', 'ant', 'a'.repeat(32)].join('-')}"</script>`)
  const refused = await change({ op: 'put', file: 'dash.html' })
  expect(refused).toBeInstanceOf(Error)
  expect((refused as Error).message).toContain('looks like a secret')
  expect((await items())[0].v).toBe(2)

  // A document beside the page, and a file outside the session folder and the temp folder.
  fs.writeFileSync(path.join(server.projectDirectory, 'notes.md'), '# Pear notes')
  expect(await change({ op: 'put', id: 'pear-notes', file: 'notes.md' })).toMatchObject({ id: 'pear-notes', v: 1 })
  expect((await items()).map((item) => [item.id, item.kind]).sort()).toEqual([['pear-dash', 'html'], ['pear-notes', 'doc']])
  expect(await change({ op: 'put', id: 'passwd', file: '/etc/hostname.md' })).toBeInstanceOf(Error)

  expect(await change({ op: 'close' })).toEqual({ id: 'pear-dash', closed: true })
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(bot!.dataDir, 'workspace-sent.json'), 'utf8')))).toEqual([`${thread}/pear-notes`])

  // A live site: published by port, listed for the machine with its link; Kimaki's own ports are refused.
  const site = await change({ op: 'site', id: 'pear-shop', port: 45173, path: '/shop', title: 'Pear shop' })
  expect(site).toMatchObject({ id: 'pear-shop', url: expect.stringMatching(/^https:\/\/[^/]+:\d+\/shop$/) })
  const listed = (await bot!.features.items.list(bot!)) as { items: any[] }
  expect(listed.items.find((item) => item.id === 'pear-shop')).toMatchObject({ thread, kind: 'site', title: 'Pear shop', site: { port: 45173, path: '/shop', url: (site as any).url } })
  expect(JSON.parse(fs.readFileSync(path.join(bot!.dataDir, 'workspace-sites.json'), 'utf8'))).toEqual({ [`${thread}/pear-shop`]: 45173 })
  const lockPort = Number(fs.readFileSync(path.join(bot!.dataDir, 'lock-port'), 'utf8'))
  expect(await change({ op: 'site', id: 'pear-bad', port: lockPort })).toBeInstanceOf(Error)
  // Again on a new port: the same link.
  expect(await change({ op: 'site', id: 'pear-shop', port: 45174 })).toMatchObject({ url: (site as any).url.replace('/shop', '/') })
  expect(await change({ op: 'close', id: 'pear-shop' })).toEqual({ id: 'pear-shop', closed: true })
  expect(JSON.parse(fs.readFileSync(path.join(bot!.dataDir, 'workspace-sites.json'), 'utf8'))).toEqual({})

  // The relay: the hub's site port reaches a web app on this machine through the bot, also its WebSocket.
  {
    const http = await import('node:http')
    const https = await import('node:https')
    const { WebSocketServer, default: WS } = await import('ws')
    const app = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`<html><head></head><body>shop ${req.url}</body></html>`))
    new WebSocketServer({ server: app }).on('connection', (ws) => ws.on('message', (data) => ws.send(`echo ${data}`)))
    await new Promise<void>((settle) => app.listen(0, '127.0.0.1', settle))
    const appPort = (app.address() as { port: number }).port
    temp.hub.workspace.sites.admit = async () => true
    const ca = fs.readFileSync(path.join(temp.paths.ca, 'ca.crt'))
    const get = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((settle, reject) => {
      https.get(url, { ca, headers }, (res) => { let body = ''; res.on('data', (c) => (body += c)); res.on('end', () => settle({ status: res.statusCode!, body })) }).on('error', reject)
    })
    try {
      const live = (await change({ op: 'site', id: 'pear-live-site', port: appPort })) as { url: string }
      const page = await waitFor({ label: 'the site through the relay', timeout: 20_000, check: async () => { const r = await get(`${live.url}cart?x=1`).catch(() => null); return r?.status === 200 ? r : null } })
      expect(page.body).toBe('<html><head></head><body>shop /cart?x=1</body></html>')
      // In the Workspace's frame the page carries the location script.
      expect((await get(live.url, { 'sec-fetch-dest': 'iframe' })).body).toContain('vocorum/site-location')
      const ws = new WS(`${live.url.replace('https', 'wss')}hmr`, { ca })
      await new Promise((settle, reject) => { ws.on('open', settle); ws.on('error', reject) })
      const echoed = new Promise<string>((settle) => ws.on('message', (data) => settle(String(data))))
      ws.send('pears')
      expect(await echoed).toBe('echo pears')
      ws.close()
      // Stopped: the hub reads it as stopped.
      await new Promise((settle) => app.close(settle))
      app.closeAllConnections?.()
      expect((await get(live.url)).status).toBeGreaterThanOrEqual(500)
      await change({ op: 'close', id: 'pear-live-site' })
    } finally {
      app.close()
    }
  }

  // Bound to its file: each save is the next version by itself, with no call from the agent.
  const boundFile = path.join(bot!.dataDir, 'workspace-bound.json')
  const versions = async (id: string) => ((await items()).find((item) => item.id === id)?.versions ?? []).length as number
  const live = createWorkspaceItems({ delayMs: 300, retryMs: 300 })
  const report = path.join(server.projectDirectory, 'report.md')
  fs.writeFileSync(report, '# Count: 1')
  expect(await live.change(bot!, { op: 'put', id: 'pear-live', threadId: thread, file: 'report.md', bind: true })).toMatchObject({ id: 'pear-live', v: 1, bound: true })
  expect(JSON.parse(fs.readFileSync(boundFile, 'utf8'))).toEqual({ [`${thread}/pear-live`]: { session: bot!.store.getState().roots[thread], directory: expect.any(String), file: 'report.md' } })
  fs.writeFileSync(report, '# Count: 2')
  await waitFor({ label: 'the save published', timeout: 20_000, check: async () => ((await versions('pear-live')) === 2 ? true : null) })
  // A save that replaces the file (write beside, then rename), as editors do.
  fs.writeFileSync(`${report}.tmp`, '# Count: 3')
  fs.renameSync(`${report}.tmp`, report)
  await waitFor({ label: 'the replaced file published', timeout: 20_000, check: async () => ((await versions('pear-live')) === 3 ? true : null) })
  // A save with a pasted key is not published; the one after it is.
  fs.writeFileSync(report, `token ${['sk', 'ant', 'b'.repeat(32)].join('-')}`)
  await new Promise((settle) => setTimeout(settle, 1_500))
  expect(await versions('pear-live')).toBe(3)
  fs.writeFileSync(report, '# Count: 4')
  await waitFor({ label: 'the clean save published', timeout: 20_000, check: async () => ((await versions('pear-live')) === 4 ? true : null) })
  // After a restart of the bot the file is watched again, and a save made meanwhile goes out.
  live.start(bot!)()
  fs.writeFileSync(report, '# Count: 5')
  const again = createWorkspaceItems({ delayMs: 300, retryMs: 300 })
  const stop = again.start(bot!)
  await waitFor({ label: 'the save made while down published', timeout: 20_000, check: async () => ((await versions('pear-live')) === 5 ? true : null) })
  fs.writeFileSync(report, '# Count: 6')
  await waitFor({ label: 'the save after the restart published', timeout: 20_000, check: async () => ((await versions('pear-live')) === 6 ? true : null) })
  // Unbound: a save is no longer published. Closing forgets the binding too.
  expect(await again.change(bot!, { op: 'put', id: 'pear-live', threadId: thread, file: 'report.md', bind: false })).toEqual({ id: 'pear-live', v: 6, unchanged: true })
  expect(JSON.parse(fs.readFileSync(boundFile, 'utf8'))).toEqual({})
  fs.writeFileSync(report, '# Count: 7')
  await new Promise((settle) => setTimeout(settle, 1_500))
  expect(await versions('pear-live')).toBe(6)
  expect(await again.change(bot!, { op: 'put', id: 'pear-live', threadId: thread, file: 'report.md', bind: true })).toMatchObject({ v: 7, bound: true })
  expect(await again.change(bot!, { op: 'close', id: 'pear-live', threadId: thread })).toEqual({ id: 'pear-live', closed: true })
  expect(JSON.parse(fs.readFileSync(boundFile, 'utf8'))).toEqual({})
  stop()
  expect((await items()).map((item) => item.id)).toEqual(['pear-notes'])

  // The agent's own tool, in a turn of this thread: the destination comes from the session, not from its input.
  fs.writeFileSync(path.join(server.projectDirectory, 'tool.html'), '<h1>From the tool</h1>')
  server.model.matchers.push(...scriptedTurn({ marker: 'ws-tool-marker', steps: [{ id: 'call_ws_put', tool: 'kimaki_workspace', input: { op: 'put', id: 'tool-page', file: 'tool.html', title: 'From the tool', show: true } }], finalText: 'Published it.' }))
  await owner.json(`/client/channels/${thread}/messages`, { method: 'POST', json: { content: 'Publish the chart ws-tool-marker' } })
  await waitFor({ label: 'the tool page', timeout: 30_000, check: async () => (await items()).find((item) => item.id === 'tool-page') ?? null })
  expect((await items()).find((item) => item.id === 'tool-page')).toMatchObject({ kind: 'html', title: 'From the tool', v: 1 })
  await waitFor({ label: 'the tool answer to the model', timeout: 20_000, check: async () => server.model.requests.some((request) => request.raw.includes('Item tool-page v1 published.')) || null })
  await waitFor({ label: 'the tool turn ended', timeout: 20_000, check: async () => (await hub.twin.prisma.message.findFirst({ where: { channelId: thread, content: { contains: 'Published it.' } } })) })

  // He presses a button the page drew: the session gets it as his turn, and the thread shows one line for it.
  // Above the thread's first marker, which is in its name and so in every turn's context.
  server.model.matchers.push({ ...reply('tool-page: approve', 'Counted two.'), priority: 400 })
  const pressed = await owner.json(`/client/threads/${thread}/workspace/tool-page/actions`, { method: 'POST', json: { v: 1, name: 'approve', data: { n: 2 } } })
  expect(pressed).toMatchObject({ result: 'done' })
  await waitFor({ label: 'the answer to the press', timeout: 30_000, check: async () => (await hub.twin.prisma.message.findFirst({ where: { channelId: thread, content: { contains: 'Counted two.' } } })) })
  expect(server.model.requests.some((request) => request.raw.includes('Workspace tool-page: approve {\\"n\\":2}'))).toBe(true)
  const lines = await hub.twin.prisma.message.findMany({ where: { channelId: thread, content: { contains: 'Workspace tool-page: approve' } } })
  expect(lines.map((line: any) => line.content)).toHaveLength(1)
  // Named after him, not after the command line the bot used.
  expect(lines[0].content).toContain('owner')
}, 120_000)

test.skipIf(!source)('plans and keys: the bot\'s report is taken by the hub and read back by the owner as one line per account', async () => {
  const { putAccounts, toWire } = await import('./account-usage.ts')
  const now = Date.now()
  const rows = [
    { id: 'cred_1', kind: 'login' as const, provider: 'anthropic', label: 'someone@example.com', account: 'someone@example.com', plan: 'Max 20x', active: true, fingerprint: 'cred_1', state: 'limited' as const, until: new Date(now + 3_600_000).toISOString(), limit: 'seven_day',
      windows: [{ name: 'five_hour', used: 0, resets_at: null }, { name: 'seven_day', used: 1, resets_at: new Date(now + 3_600_000).toISOString() }], extra: { enabled: false, used: null, limit: null },
      threads: [{ id: '300000000000000002', working: true }], last_limited: { at: new Date(now - 60_000).toISOString(), until: new Date(now + 3_600_000).toISOString(), limit: 'seven_day' }, checked_at: new Date(now).toISOString() },
    { id: 'cred_2', kind: 'login' as const, provider: 'openai', label: 'OAuth', account: 'other@example.com', plan: 'ChatGPT Pro', active: true, fingerprint: 'cred_2', state: 'ok' as const, windows: [{ name: 'seven_day', used: 0.19, resets_at: new Date(now + 86_400_000).toISOString() }], balance: { amount: 12, currency: 'credits' }, checked_at: new Date(now).toISOString() },
    { id: 'cred_3', kind: 'key' as const, provider: 'anthropic', label: 'Work key …9f3a', active: false, fingerprint: 'f'.repeat(64), state: 'no_credit' as const, checked_at: new Date(now).toISOString() },
  ]
  const response = await putAccounts(bot!, rows)
  if (response instanceof Error) throw response
  expect(response.status, await response.clone().text()).toBe(200)
  const read = (await owner.json('/client/usage/plans')) as { accounts: any[] }
  expect(read.accounts.map((account) => [account.id, account.kind, account.status]).sort()).toEqual(rows.map((row) => [toWire(row)['id'], row.kind === 'key' ? 'key' : 'plan', toWire(row)['status']]).sort())
  const claude = read.accounts.find((account) => account.id === 'claude:someone@example.com')
  expect(claude).toMatchObject({ provider: 'Claude', name: 'Max 20x', active: true, machines: [machine], limited_by: { limit: 'seven_day' }, limits: [{ id: 'five_hour', used: 0 }, { id: 'seven_day', used: 100 }] })
  expect(read.accounts.find((account) => account.kind === 'key')).toMatchObject({ provider: 'Anthropic', name: 'Work key', hint: '…9f3a', status: 'credit' })
}, 60_000)
