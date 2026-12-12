import { test, expect, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOutbox } from './hub-outbox.ts'
import { journal, closeJournal } from './delivery-store.ts'
import { hubSender } from './hub-sender.ts'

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
    void box.put('/api/v10/channels/1/messages', 'POST', '{}')
    void box.put('/api/v10/channels/1/messages/4', 'PATCH', '{}')
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.length).toBeLessThanOrEqual(25)
    expect(calls[0]).not.toBe('edit')
    hubSender(owner).stop(); closeJournal(owner)
    createOutbox(owner, hub, 'fixture')
    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toEqual([calls[0], calls[0], 'edit'])
    expect(journal(owner).prepare('SELECT * FROM outbox').all()).toHaveLength(0)
  } finally {
    vi.unstubAllGlobals(); vi.useRealTimers(); closeJournal(owner); rmSync(owner.dataDir,{recursive:true})
  }
})
