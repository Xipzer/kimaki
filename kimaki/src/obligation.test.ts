import {EventEmitter} from 'node:events'
import {Events} from 'discord.js'
import {test,expect,vi} from 'vitest'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {obligationReceipt} from './obligation.ts'
import {closeJournal} from './delivery-store.ts'
import {hubSender} from './hub-sender.ts'
import {createDeliveries} from './delivery.ts'
import {createIngress} from './ingress.ts'

test.each([true,false])('rollback replay enters once across restart (plain first: %s)',async plainFirst=>{
  const dataDir=mkdtempSync(join(tmpdir(),'rollback-'))
  const bot={dataDir,hubGateway:'https://hub.invalid'} as never
  const bodies:unknown[]=[]
  vi.useFakeTimers()
  vi.stubGlobal('fetch',async (_:string,init:RequestInit)=>{bodies.push(JSON.parse(String(init.body)));return Response.json({})})
  const run=vi.fn()
  const deliver=(plain:boolean)=>{
    const receipt=obligationReceipt(bot,plain?undefined:{id:'owed',revision:1},'msg','thread')
    if(receipt){run();receipt('original')}
  }
  try {
    deliver(plainFirst)
    await vi.advanceTimersByTimeAsync(10)
    hubSender(bot).stop();closeJournal(bot)
    deliver(!plainFirst)
    await vi.advanceTimersByTimeAsync(10)
    expect(run).toHaveBeenCalledOnce()
    expect(bodies).toEqual([{messageId:'msg',threadId:'thread',sessionId:'original',revision:1,outcome:'accepted'}])
  } finally {hubSender(bot).stop();closeJournal(bot);vi.unstubAllGlobals();vi.useRealTimers();rmSync(dataDir,{recursive:true})}
})

test('no project answers undelivered, raw-only replay answers the same without fetching', async()=>{
  const dataDir=mkdtempSync(join(tmpdir(),'owed-'))
  const discord=new EventEmitter()
  const project=vi.fn(async()=>undefined)
  const bot={discord,dataDir,hubGateway:'https://hub.invalid',opencode:{ready:Promise.resolve()},db:{query:{channel_directories:{findFirst:project}}}} as never
  const bodies:unknown[]=[]
  vi.stubGlobal('fetch',async (_:string,init:RequestInit)=>{bodies.push(JSON.parse(String(init.body)));return Response.json({})})
  try {
    createIngress().register(bot)
    const raw={t:'MESSAGE_CREATE',d:{id:'msg',channel_id:'chan',obligation:{id:'test',revision:1}}}
    discord.emit(Events.Raw,raw)
    discord.emit(Events.MessageCreate,{id:'msg',type:0,author:{id:'user'},channelId:'chan',channel:{id:'chan',isThread:()=>false},inGuild:()=>true})
    await vi.waitFor(()=>expect(bodies).toHaveLength(1))
    expect(bodies[0]).toMatchObject({outcome:'undelivered',reason:expect.stringMatching(/project/i)})
    discord.emit(Events.Raw,raw)
    await vi.waitFor(()=>expect(bodies).toHaveLength(2))
    expect(bodies[1]).toEqual(bodies[0]);expect(project).toHaveBeenCalledOnce()
  } finally {hubSender(bot).stop();closeJournal(bot);vi.unstubAllGlobals();rmSync(dataDir,{recursive:true})}
})

test('lost ack is replayed from disk and only a new revision can enter again',async()=>{
  const dataDir=mkdtempSync(join(tmpdir(),'obligation-'))
  const bot={dataDir,hubGateway:'https://hub.invalid'} as never
  const bodies:unknown[]=[]
  vi.useFakeTimers()
  vi.stubGlobal('fetch',async (_:string,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)))
    if (bodies.length===1) throw Error('lost')
    return new Response(null,{status:409})
  })
  try {
    const enter=(revision:number)=>obligationReceipt(bot,{id:'one',revision},'m','t')
    enter(1)!('s')
    await vi.advanceTimersByTimeAsync(5)
    hubSender(bot).stop();closeJournal(bot)
    expect(enter(1)).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    const ack={messageId:'m',threadId:'t',sessionId:'s',revision:1,outcome:'accepted'}
    expect(bodies).toEqual([ack,ack])
    expect(enter(2)).toBeTypeOf('function')
  } finally {hubSender(bot).stop();closeJournal(bot);vi.unstubAllGlobals();vi.useRealTimers();rmSync(dataDir,{recursive:true})}
})

test('capture choice and revision before a busy thread waits through a gateway burst',()=>{
  const socket=new EventEmitter()
  const deliveries=createDeliveries()
  deliveries.watch(socket as never)
  socket.emit(Events.Raw,{t:'MESSAGE_CREATE',d:{id:'first',delivery:'fork',obligation:{id:'o',revision:1}}})
  const captured=deliveries.capture('first')
  for(let i=0;i<1100;i++) socket.emit(Events.Raw,{t:'MESSAGE_CREATE',d:{id:String(i),delivery:'queue'}})
  expect(captured).toEqual({delivery:'fork',obligation:{id:'o',revision:1}})
  socket.emit(Events.Raw,{t:'MESSAGE_CREATE',d:{id:'first',obligation:{id:'o',revision:2}}})
  expect(deliveries.capture('first')).toEqual({delivery:undefined,obligation:{id:'o',revision:2}})
})
