import { expect,test,vi } from 'vitest'
import { createPluginWait } from './sessions.ts'

vi.mock('node:timers/promises',async importOriginal=>({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout:(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms)),
}))

test('a cold directory takes 15 seconds to activate: the message waits and continues once',async()=>{
  vi.useFakeTimers()
  const start=Date.now(), progress=vi.fn(), prompt=vi.fn()
  const client={integration:{list:async()=>({})},plugin:{list:async()=>({data:Date.now()-start<15_000?[]:[{id:'kimaki',state:{status:'active'}}]})}}
  try {
    const wait=createPluginWait({opencode:{endpoint:{client}}} as never)
    const result=wait('/fixture',progress).then(error=>error ?? prompt())
    await vi.advanceTimersByTimeAsync(12_000)
    expect(prompt).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(await result).toBeUndefined()
    expect(progress).toHaveBeenCalledOnce()
    expect(prompt).toHaveBeenCalledOnce()
  } finally {vi.useRealTimers()}
})
