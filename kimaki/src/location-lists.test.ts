// Fork (item 117): the bot's lists answer for a cold project as for a warm one.
import { expect, test } from 'vitest'

import { createLocationLists } from './location-lists.ts'

const cold = new Error('OpenCode model.list failed: Location plugins did not finish activating')

test("a cold project answers with the machine's last list at once, and its own once warm", async () => {
  const warm = new Set(['/busy'])
  const calls: string[] = []
  const lists = createLocationLists(async (directory) => {
    calls.push(directory)
    if (!warm.has(directory)) {
      warm.add(directory)
      return cold
    }
    return directory === '/busy' ? ['a', 'b'] : ['a', 'b', 'local']
  }, { machineWide: true, patienceMs: 50 })
  expect(await lists('/busy')).toEqual(['a', 'b'])
  // The idle thread's project is cold: the machine's list, not an empty one.
  expect(await lists('/idle')).toEqual(['a', 'b'])
  // That call warmed it: its own list next time.
  expect(await lists('/idle')).toEqual(['a', 'b', 'local'])
  expect(calls).toEqual(['/busy', '/idle', '/idle'])
})

test('a slow project answers with its last list within the patience, and keeps the new one', async () => {
  let mode: 'old' | 'slow' | 'hang' = 'old'
  const lists = createLocationLists(async () => {
    if (mode === 'old') return ['old']
    if (mode === 'hang') return new Promise<string[]>(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 200))
    return ['new']
  }, { patienceMs: 20 })
  expect(await lists('/p')).toEqual(['old'])
  mode = 'slow'
  const started = Date.now()
  expect(await lists('/p')).toEqual(['old'])
  expect(Date.now() - started).toBeLessThan(150)
  // The slow answer, once in, is what the next call gets when OpenCode does not answer in time.
  await new Promise((resolve) => setTimeout(resolve, 250))
  mode = 'hang'
  expect(await lists('/p')).toEqual(['new'])
})

test('a machine that never listed waits for the first warm answer; an error only when none comes', async () => {
  let tries = 0
  const warming = createLocationLists(async () => (++tries < 3 ? cold : ['a']), { firstMs: 1_000, retryMs: 10 })
  expect(await warming('/p')).toEqual(['a'])
  const never = createLocationLists(async () => cold, { firstMs: 60, retryMs: 10 })
  expect(await never('/p')).toBe(cold)
})

test("a project's own list (agents, commands) never borrows another project's: a cold one waits for its own", async () => {
  const warm = new Set(['/a'])
  const lists = createLocationLists(async (directory) => {
    if (!warm.has(directory)) {
      warm.add(directory)
      return cold
    }
    return [directory]
  }, { firstMs: 1_000, retryMs: 10 })
  expect(await lists('/a')).toEqual(['/a'])
  expect(await lists('/b')).toEqual(['/b'])
})
