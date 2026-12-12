import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, expect, vi } from 'vitest'
import { knownCopies } from './discord-copy.ts'
import { createQueueMerge } from './queue-merge.ts'
import { emptyView, reduce } from './thread-reducer.ts'
import { DEFAULT_PREFS } from './test/replay.ts'

test('one hundred text deltas do not invalidate the thread table', () => {
  const view = emptyView({sessionId:'s',threadId:'t',channelId:'t',directory:'.'} as never)
  for (let created = 1; created <= 100; created++) {
    expect(reduce({view, prefs:DEFAULT_PREFS, event:{type:'session.text.delta', created, data:{sessionID:'s',delta:'a'}} as never}).view).toBe(view)
  }
})

test('a negative lookup lasts for exactly that binding', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'copies-'))
  const get = vi.fn(async () => ({ metadata: {} }))
  const roots = {t:'s'}
  const bot = {dataDir,peerDataDirs:[],store:{getState:()=>({roots})},opencode:{endpoint:{client:{session:{get}}}}} as never
  try {
    await knownCopies(bot); await knownCopies(bot)
    expect(get).toHaveBeenCalledTimes(1)
    roots.t = 'new'; await knownCopies(bot)
    expect(get).toHaveBeenCalledTimes(2)
  } finally {fs.rmSync(dataDir,{recursive:true})}
})

test('a failed state read never becomes an empty overwrite', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'state-'))
  const file = path.join(dataDir,'queue-merge.json')
  try {
    fs.writeFileSync(file,'{"auto":[')
    const q = createQueueMerge()
    q.isAuto({dataDir} as never, '1')
    expect(()=>q.setAuto({dataDir} as never,'1',true)).toThrow()
    expect(fs.readFileSync(file,'utf8')).toBe('{"auto":[')
  } finally {fs.rmSync(dataDir,{recursive:true})}
})
