// Discord can still reach OpenCode when the hub (or its local bot) is down.
// Only the page record is retried. An outbox worker must never submit a turn.
import type { Bot } from './bot.ts'
import { journal } from './delivery-store.ts'
import { hubSender, transient } from './hub-sender.ts'
import { askPeers } from './mirror.ts'
import { maskBody } from './secret-mask.ts'

type Entry = {sessionId:string; item:string; body:{v:number;briefing:string}}
export const recordAnswers = (bot:Bot, entry:Entry) => askPeers<{status:number}>(bot,'briefing.answers',entry,4000)
export const unavailable = (result:{status:number}|null) => !result || transient(result.status)

function outbox(bot:Bot) {
  const db=journal(bot)
  db.exec('CREATE TABLE IF NOT EXISTS briefing_outbox(id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
  return db
}

function schedule(bot:Bot,id:string,payload:string) {
  hubSender(bot).submit(`briefing:${id}`,{delay:500,send:async()=>{
    const result=await recordAnswers(bot,JSON.parse(payload))
    if (unavailable(result)) return false
    // 409 means already kept, a concurrent page send, or a superseding version.
    if (result?.status!==200 && result?.status!==409) return false
    outbox(bot).prepare('DELETE FROM briefing_outbox WHERE id=?').run(id)
    return true
  }})
}

export function queueAnswers(bot:Bot,entry:Entry) {
  const id=JSON.stringify([entry.sessionId,entry.item,entry.body.v,entry.body.briefing])
  const payload=maskBody(JSON.stringify(entry))
  if(outbox(bot).prepare('INSERT OR IGNORE INTO briefing_outbox VALUES(?,?)').run(id,payload).changes) schedule(bot,id,payload)
}

export function resumeAnswers(bot:Bot) {
  if (!bot.peerDataDirs.length || bot.hubGateway) return
  for(const row of outbox(bot).prepare('SELECT * FROM briefing_outbox').all()) schedule(bot,String(row.id),String(row.payload))
}
