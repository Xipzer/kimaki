import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { syncSessionTranscript, writeTranscript } from './session-events.ts'

test('run end appends the new tail with one page and falls back after revert', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'transcript-'))
  const session = { id:'s', title:'fixture', location:{directory:'.'}, time:{updated:1000} }
  const messages = Array.from({length:501}, (_,n)=>({id:`m${n}`,type:'user',text:`item${n}`,time:{created:n}}))
  let pages = 0
  const client = {session:{ get:async()=>session },message:{list:async ({cursor,order,limit})=>{
    pages++
    const offset = Number(cursor ?? 0)
    return {data:(order==='desc' ? [...messages].reverse():messages).slice(offset,offset+limit),cursor:{next:offset+limit<messages.length ? String(offset+limit):null}}
  }}} as never
  const sync = ()=>syncSessionTranscript({client,dataDir,sessionId:'s'})
  const file = path.join(dataDir,'transcripts/s.md')
  try {
    await sync()
    pages=0
    messages.push({id:'new',type:'user',text:'last',time:{created:1010}})
    await sync()
    expect(pages).toBe(1)
    const incremental = fs.readFileSync(file,'utf8')
    await writeTranscript({client,dataDir,session:session as never})
    expect(fs.readFileSync(file,'utf8')).toBe(incremental)
    messages.splice(50)
    await sync()
    expect(fs.readFileSync(file,'utf8')).not.toContain('item50')
  } finally {fs.rmSync(dataDir,{recursive:true})}
})
