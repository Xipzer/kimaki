import { test, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOutbox } from './hub-outbox.ts'
import { journal, closeJournal } from './delivery-store.ts'
import { hubSender } from './hub-sender.ts'

test.each([false,true])('legacy create is not repeated; deterministic 500 cannot block a later create (%s)', async supported => {
  const owner = {dataDir:mkdtempSync(join(tmpdir(),'send-once-'))}
  vi.useFakeTimers()
  let attempts = 0
  vi.stubGlobal('fetch', async (_:string, init:RequestInit) => {
    const payload = JSON.parse(Buffer.from(init.body as Uint8Array).toString())
    if (payload.content === 'first') {
      attempts++
      if (!supported) throw Error('lost after write')
      return Response.json({}, {status:500})
    }
    return Response.json({id:'2'})
  })
  try {
    const box = createOutbox(owner,'https://fixture.invalid','test')
    box.setSendOnce(supported)
    const route='/api/v10/channels/1/messages'
    void box.put(route,'POST',JSON.stringify({content:'first'})).catch(()=>{})
    const second = box.put(route,'POST',JSON.stringify({content:'second'}))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(attempts).toBe(supported ? 3 : 1)
    expect((await second).ok).toBe(true)
    expect(journal(owner).prepare('SELECT * FROM dead_letters').all()).toHaveLength(1)
  } finally {hubSender(owner).stop(); vi.unstubAllGlobals();vi.useRealTimers();closeJournal(owner);rmSync(owner.dataDir,{recursive:true})}
})

test('a multipart mirror PUT cannot be overtaken by its later delete', async () => {
  const owner = { dataDir: mkdtempSync(join(tmpdir(), 'outbox-')) }
  const calls: string[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    calls.push(init.method!)
    return Response.json({})
  })
  try {
    const box = createOutbox(owner, 'https://hub.invalid', 'fixture')
    const form = new FormData()
    form.set('files[0]', new Blob(['a']), 'a.txt')
    const path = '/hub/mirror/messages/4'
    await Promise.all([box.put(path,'PUT',form),box.put(path,'DELETE')])
    expect(calls).toEqual(['PUT','DELETE'])
  } finally { vi.unstubAllGlobals(); closeJournal(owner); rmSync(owner.dataDir,{recursive:true}) }
})

test('lost POST response then process restart reuses the nonce before editing', async () => {
  const owner = { dataDir: mkdtempSync(join(tmpdir(), 'outbox-')) }
  const calls: string[] = []
  vi.useFakeTimers()
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const payload = JSON.parse(Buffer.from(init.body as Uint8Array).toString())
    calls.push(payload.nonce ?? 'edit')
    if (calls.length === 1) throw Error('lost response')
    return Response.json({id:'4'})
  })
  try {
    const hub = 'https://hub.invalid'
    const box = createOutbox(owner, hub, 'fixture')
    box.setSendOnce(true)
    void box.put('/api/v10/channels/1/messages', 'POST', '{}')
    void box.put('/api/v10/channels/1/messages/4', 'PATCH', '{}')
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.length).toBeLessThanOrEqual(25)
    expect(calls[0]).not.toBe('edit')
    hubSender(owner).stop(); closeJournal(owner)
    createOutbox(owner, hub, 'fixture').setSendOnce(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toEqual([calls[0], calls[0], 'edit'])
    expect(journal(owner).prepare('SELECT * FROM outbox').all()).toHaveLength(0)
  } finally {
    vi.unstubAllGlobals(); vi.useRealTimers(); closeJournal(owner); rmSync(owner.dataDir,{recursive:true})
  }
})
