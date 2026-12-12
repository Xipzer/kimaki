import {expect,test,vi} from 'vitest'
import {activityProducer} from './hub-activity.ts'
import {hubSender} from './hub-sender.ts'
test('negotiated activity renews while waiting, sends an empty transition and renegotiates 409',async()=>{
  vi.useFakeTimers()
  const threads:Record<string,unknown>={one:{turn:{startedAt:12},children:{child:{running:true}},forms:{},permissions:{a:{}}}}
  const bot={store:{getState:()=>({threads})},hubGateway:'https://hub.invalid'} as never
  const hello=vi.fn()
  const reports:unknown[]=[]
  vi.stubGlobal('fetch',async (_url:string,init:RequestInit)=>{
    reports.push(JSON.parse(String(init.body)))
    return new Response('{}',{status:reports.length===3?409:200})
  })
  const producer=activityProducer(bot,hello)
  try {
    producer.changed();await vi.advanceTimersByTimeAsync(1000);expect(reports).toHaveLength(0)
    producer.start('epoch');await vi.advanceTimersByTimeAsync(10500)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toMatchObject({epoch:'epoch',threads:[{id:'one',running:true,workers:true,waiting:true,startedAt:12}]})
    delete threads.one;producer.changed();await vi.advanceTimersByTimeAsync(500)
    expect(reports[2]).toMatchObject({threads:[]});expect(hello).toHaveBeenCalledOnce()
  } finally {producer.stop();hubSender(bot).stop();vi.useRealTimers();vi.unstubAllGlobals()}
})
