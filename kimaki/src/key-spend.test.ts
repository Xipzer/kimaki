// Fork: an API key's spend counted from the runs (key-spend.ts).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@libsql/client'
import { expect, test } from 'vitest'

import { createKeySpend } from './key-spend.ts'

test('answers finished since the last count go to the key active for their provider; a plan or another provider counts for none', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-'))
  const dbFile = path.join(dir, 'opencode.db')
  const db = createClient({ url: `file:${dbFile}` })
  await db.execute('CREATE TABLE session_message (id text PRIMARY KEY, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)')
  const t0 = Date.UTC(2026, 11, 10, 12, 0, 0)
  let n = 0
  const answer = (provider: string, cost: number, completed: number, type = 'assistant') => db.execute({
    sql: 'INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [`m${++n}`, 's', type, n, completed - 5_000, completed, JSON.stringify({ model: { providerID: provider }, cost, time: { created: completed - 5_000, completed } })],
  })
  await answer('anthropic', 5, t0 - 1_000) // before counting started
  const spend = createKeySpend({ dataDir: dir, dbFile })
  const keys = new Map([['anthropic', 'cred_a']])
  expect(spend.spendOf('cred_a', t0)).toBeNull()
  await spend.count(t0, keys)
  expect(spend.spendOf('cred_a', t0)).toEqual({ today: 0, month: 0 })

  await answer('anthropic', 0.25, t0 + 60_000)
  await answer('anthropic', 0.5, t0 + 120_000)
  await answer('openai', 3, t0 + 120_000)
  await answer('anthropic', 9, t0 + 120_000, 'user')
  await spend.count(t0 + 300_000, keys)
  expect(spend.spendOf('cred_a', t0 + 300_000)).toEqual({ today: 0.75, month: 0.75 })

  // The next day: today starts again (an answer finished just before midnight is yesterday's), the month goes on.
  // On a plan (no active key) nothing is counted.
  const t1 = Date.UTC(2026, 11, 11)
  await answer('anthropic', 1, t1 - 1_000)
  await spend.count(t1, keys)
  await answer('anthropic', 2, t1 + 1_000)
  await spend.count(t1 + 2_000, new Map())
  expect(spend.spendOf('cred_a', t1 + 2_000)).toEqual({ today: 0, month: 1.75 })
  // Kept across a restart.
  expect(createKeySpend({ dataDir: dir, dbFile }).spendOf('cred_a', t1 + 2_000)).toEqual({ today: 0, month: 1.75 })
  db.close()
})
