// Fork: what each API key of this machine has spent, counted from the runs (Vocorum docs/plan-usage.md `spend`).
// No provider tells a key's spend without an admin key, so the machine counts it: OpenCode prices every model
// answer (`cost`, in US dollars, from the model's price per token), and each answer finished since the last count
// goes to the key that is active for its provider now. Answers on a signed-in plan count for no key.
//
//   every usage tick (account-usage.ts) ─▶ OpenCode's database, read only: answers finished since the last count
//                                        ─▶ <dataDir>/key-spend.json {cursor, days: {<credential>: {<UTC day>: dollars}}}
//                                        ─▶ spend {today, month} per key in PUT /hub/usage/plans
//
// Counting starts when this first runs: the month before that is not known (which key served an answer is not
// kept anywhere), so the first month is a partial one.

import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@libsql/client'

import { createLogger } from './logger.ts'

const logger = createLogger('SPEND')
const DAYS_KEPT = 62

type Saved = { cursor: number; days: Record<string, Record<string, number>> }
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function createKeySpend({ dataDir, dbFile }: { dataDir: string; dbFile: string }) {
  const file = path.join(dataDir, 'key-spend.json')
  let saved: Saved | null = null
  const load = (): Saved => {
    if (saved) return saved
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Saved>
      saved = { cursor: typeof value.cursor === 'number' ? value.cursor : 0, days: value.days && typeof value.days === 'object' ? value.days : {} }
    } catch {
      saved = { cursor: 0, days: {} }
    }
    return saved
  }
  const keep = () => {
    try {
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600 })
      fs.renameSync(temp, file)
    } catch (error) {
      logger.warn('could not keep the key spend', error)
    }
  }

  // The answers finished in (from, to], summed per provider and UTC day.
  async function finished(from: number, to: number): Promise<Array<{ provider: string; day: string; cost: number }> | null> {
    if (!fs.existsSync(dbFile)) return null
    const client = createClient({ url: ':memory:' })
    try {
      await client.execute({ sql: 'ATTACH DATABASE ? AS opencode', args: [`file:${dbFile}?mode=ro`] })
      // time_created bounds the scan: an answer is finished within hours of its start.
      const rows = await client.execute({
        sql: `SELECT json_extract(data, '$.model.providerID') AS provider, date(json_extract(data, '$.time.completed') / 1000, 'unixepoch') AS day,
                     SUM(json_extract(data, '$.cost')) AS cost
              FROM opencode.session_message
              WHERE type = 'assistant' AND time_created > ? AND json_extract(data, '$.time.completed') > ? AND json_extract(data, '$.time.completed') <= ?
              GROUP BY provider, day`,
        args: [from - 6 * 3_600_000, from, to],
      })
      const out: Array<{ provider: string; day: string; cost: number }> = []
      for (const row of rows.rows) {
        const cost = Number(row['cost'])
        if (typeof row['provider'] === 'string' && typeof row['day'] === 'string' && Number.isFinite(cost) && cost > 0) out.push({ provider: row['provider'], day: row['day'], cost })
      }
      return out
    } catch (error) {
      logger.warn('could not read the answers from OpenCode', error)
      return null
    } finally {
      client.close()
    }
  }

  /** Counts what was answered since the last count; `activeKeys`: provider to the key credential active for it now. */
  async function count(now: number, activeKeys: ReadonlyMap<string, string>): Promise<void> {
    const state = load()
    // First run: start here, nothing before is known.
    if (state.cursor === 0) {
      state.cursor = now
      return keep()
    }
    if (now <= state.cursor) return
    const sums = await finished(state.cursor, now)
    if (!sums) return
    for (const { provider, day: d, cost } of sums) {
      const key = activeKeys.get(provider)
      if (!key) continue
      const days = (state.days[key] ??= {})
      days[d] = (days[d] ?? 0) + cost
    }
    state.cursor = now
    const oldest = day(now - DAYS_KEPT * 86_400_000)
    for (const days of Object.values(state.days)) for (const d of Object.keys(days)) if (d < oldest) delete days[d]
    keep()
  }

  /** A key's spend in US dollars, today and this month (UTC), rounded to the cent; null before any count. */
  function spendOf(credential: string, now: number): { today: number; month: number } | null {
    const state = load()
    if (state.cursor === 0) return null
    const days = state.days[credential] ?? {}
    const today = day(now), month = today.slice(0, 7)
    const round = (n: number) => Math.round(n * 100) / 100
    return { today: round(days[today] ?? 0), month: round(Object.entries(days).filter(([d]) => d.startsWith(month)).reduce((sum, [, n]) => sum + n, 0)) }
  }

  return { count, spendOf }
}
