import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import './agent-ui.ts'
import { takeChoice } from './mirror-choice.ts'
import { closeJournal } from './delivery-store.ts'
import type { Bot } from './bot.ts'

test('a hub and Discord click with the peer offline still have one durable winner',async()=>{
  const a=mkdtempSync(join(tmpdir(),'discord-')), b=mkdtempSync(join(tmpdir(),'hub-'))
  const peer=(dataDir:string,other:string,hubUrl:string|null)=>({dataDir,peerDataDirs:[other],hubUrl,store:{getState:()=>({sessionThreads:{s:'t'},threads:{}})}} as unknown as Bot)
  const hub=peer(b,a,'https://hub.invalid'), discord=peer(a,b,null)
  const first={kind:'buttons',sessionId:'s',id:'same',label:'A'}
  try {
    const results=await Promise.all([takeChoice(hub,first),takeChoice(discord,{...first,label:'B'})])
    expect(results.filter(r=>r.chosen)).toHaveLength(1)
    expect(results[0]?.label).toBe(results[1]?.label)
    closeJournal(hub);closeJournal(discord)
    expect((await takeChoice(hub,first)).chosen).toBe(false)
  } finally {
    closeJournal(hub);closeJournal(discord)
    for(const dir of [a,b])rmSync(dir,{recursive:true})
  }
})
