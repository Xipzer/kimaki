import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { closeJournal, journal } from './delivery-store.ts'
import { replaceQueued, resumePlan } from './queue-plan.ts'
import type { Bot } from './bot.ts'

test.each(['cancel', 'prompt', 'accepted'])('recover after stop at %s', async point => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'plan-'))
  const inbox = new Set(['a', 'b'])
  const delivered = new Set(['b'])
  const calls: string[] = []
  let stopped = false
  const client = {
    message: { list: async () => ({ data: [...delivered].map(id => ({id})), cursor: {} }) },
    session: {
      inbox: {
        list: async () => [...inbox].map(id => ({id})),
        cancel: async ({inboxID}) => {
          expect(journal(bot).prepare('SELECT plan FROM plans').get()?.plan).toContain('replacement')
          inbox.delete(inboxID)
          if (inboxID === 'b' || point === 'cancel') throw Error('answer lost')
        },
      },
      prompt: async ({id}) => {
        if (!stopped && point === 'prompt') throw Error('offline')
        expect(inbox.has('a')).toBe(false)
        calls.push(id); delivered.add(id)
        if (!stopped && point === 'accepted') throw Error('answer lost')
        return {id}
      },
    },
  }
  const bot = { dataDir, opencode: { endpoint: {client} } } as unknown as Bot
  try {
    await replaceQueued(bot, { sessionID: 's', replacements: ['a','b'].map(old => ({ old, next: { sessionID: 's', id: old+'2', text: 'replacement' } })) })
    closeJournal(bot); stopped = true
    inbox.delete('b')
    await resumePlan(bot, 's')
    expect(calls).toEqual(['a2'])
    expect(journal(bot).prepare('SELECT plan FROM plans').get()).toBeUndefined()
  } finally { closeJournal(bot); rmSync(dataDir, {recursive:true}) }
})
