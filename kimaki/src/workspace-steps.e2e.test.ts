// Fork: exercise the same startup and event routing as both deployed clients. All
// messages, tool inputs, data directories and gateway connections are test fixtures.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { STEP_FILE } from './workspace-steps.ts'
import { TEST_USER_ID, scriptedTurn, seedProjectChannel, startOpencodeTestServer, startTestBot, startTwin, tempDataDir, waitForFooter } from './test/harness.ts'

test('only the hub records the public step; both chats show the same finished turn', async () => {
  const marker = 'steps-fixture', label = 'Check the sample'
  const server = await startOpencodeTestServer({ matchers: scriptedTurn({
    marker,
    steps: [{ id: 'sample-call', tool: 'shell', input: { description: label, command: 'printf fixture_result', hasSideEffect: true } }],
    finalText: 'Sample checked.',
  }) })
  const chats: string[] = []
  // Only the Vocorum fixture implements its machine API. The ordinary gateway returns 404.
  let machineInfo: string | null = null
  const fetch = globalThis.fetch
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => String(url) === machineInfo
    ? Promise.resolve(Response.json({ machine: 'test-machine', avatar: null, guild_icon: null }))
    : fetch(url, init))
  try {
    for (const home of ['discord', 'gateway', 'vocorum']) {
      const twin = await startTwin({ gateway: home !== 'discord' }), dir = tempDataDir()
      machineInfo = home === 'vocorum' ? `${new URL(twin.discord.restUrl).origin}/hub/machine-icons` : null
      try {
        await seedProjectChannel({ dataDir: dir, channelId: twin.channelId, guildId: twin.discord.guildId, directory: server.projectDirectory })
        const bot = await startTestBot({ dataDir: dir, twin, server })
        try {
          const channel = twin.discord.channel(twin.channelId)
          await channel.user(TEST_USER_ID).sendMessage({ content: marker })
          const thread = await channel.waitForThread({ timeout: 10_000 })
          await waitForFooter({ discord: twin.discord, threadId: thread.id })
          chats.push(await twin.discord.thread(thread.id).text())
          const file = path.join(dir, STEP_FILE)
          expect(fs.existsSync(file)).toBe(home === 'vocorum')
          if (home === 'vocorum') {
            const db = new DatabaseSync(file, { readOnly: true })
            try {
              const root = bot.store.getState().roots[thread.id]!
              const rows = db.prepare('SELECT * FROM steps WHERE thread=? AND root=? AND source=? ORDER BY id').all(thread.id, root, root)
              expect(rows.filter((r) => r.kind === 'tool')).toMatchObject([{ tool: 'shell', label, outcome: 'done' }])
              expect(rows.some((r) => r.kind === 'edge' && r.outcome === 'succeeded')).toBe(true)
              for (const hidden of [marker, 'printf', 'fixture_result', 'Sample checked.']) expect(JSON.stringify(rows)).not.toContain(hidden)
            } finally { db.close() }
          }
        } finally { await bot.stop() }
      } finally { await twin.stop(); fs.rmSync(dir, { recursive: true, force: true }) }
    }
    expect(new Set(chats).size).toBe(1)
    expect(chats[0]).toMatchInlineSnapshot(`
      "--- from: user (tommy)
      steps-fixture
      --- from: assistant (TestBot)
      -# *using deterministic-provider/deterministic-v2 ⋅ build*
      -# ┣ shell _Check the sample_

      Sample checked.
      -# *main ⋅ Ns ⋅ N% ⋅ deterministic-v2*"
    `)
  } finally { spy.mockRestore(); await server.stop() }
}, 60_000)
