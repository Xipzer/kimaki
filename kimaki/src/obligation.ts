import type { Bot } from './bot.ts'
import type { Obligation } from './delivery.ts'
import { journal } from './delivery-store.ts'
import { hubJson, hubSender } from './hub-sender.ts'

export type Receipt = (sessionId:string|null, reason?:string)=>void

// The hub owns the retry cursor. Its repeat replays a saved receipt, never
// another prompt. Keep the receipt even when the hub accepted it.
export function obligationReceipt(bot: Bot, obligation: Obligation | undefined, messageId:string, threadId:string):Receipt | null {
  if (!obligation || !bot.hubGateway) return ()=>{}
  const {id,revision}=obligation
  const key=JSON.stringify(['delivery',id,revision])
  const db=journal(bot)
  const post=(body:unknown)=>hubSender(bot).submit(key,{send:async()=>{
    const response=await hubJson(bot.token,`${bot.hubGateway}/hub/delivery/${encodeURIComponent(id)}/ack`,body,'POST')
    return response.ok || [400,404,409].includes(response.status)
  }})
  const saved=db.prepare('SELECT result FROM receipts WHERE id=?').get(key)
  if(saved){
    post(JSON.parse(String(saved.result)))
    return null
  }
  return (sessionId,reason)=>{
    const body={messageId,threadId,sessionId,revision,outcome:reason?'undelivered':'accepted',...(reason && {reason})}
    if(db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)').run(key,JSON.stringify(body)).changes) post(body)
  }
}
