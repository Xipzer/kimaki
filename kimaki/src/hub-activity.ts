import type { Bot } from './bot.ts'
import { hubJson, hubSender, transient } from './hub-sender.ts'

// A complete lease, including an empty transition. Never derive activity
// from who happens to be watching the reasoning stream.
export function activityProducer(bot:Bot, hello:()=>void) {
  let epoch:string | undefined
  let seq = 0
  let timer:NodeJS.Timeout | undefined
  let renewal:NodeJS.Timeout | undefined
  let previous = ''
  function stop() {
    epoch = undefined
    clearTimeout(timer); clearInterval(renewal)
    timer = renewal = undefined
  }
  function snapshot(force=false) {
    if (!epoch) return
    const threads = Object.entries(bot.store.getState().threads).flatMap(([id,v])=>{
      const running = !!v.turn
      const workers = Object.values(v.children).some(child=>child.running)
      const waiting = !!(Object.keys(v.forms).length || Object.keys(v.permissions).length)
      return running || workers || waiting ? [{id,running,workers,waiting,...(v.turn && {startedAt:v.turn.startedAt})}] : []
    })
    const digest = JSON.stringify(threads)
    if (!force && digest===previous) return
    previous = digest
    const body = {epoch,seq:++seq,threads}
    hubSender(bot).submit('activity',{latest:true,send:async()=>{
      if (epoch !== body.epoch) return true
      const response = await hubJson(bot.token,`${bot.hubGateway}/hub/activity`,body)
      if (epoch===body.epoch && response.status===409) {stop();hello()}
      return !transient(response.status)
    }})
  }
  return {
    start(value:unknown) {
      stop()
      if (typeof value!=='string' || !value) return
      epoch=value
      snapshot(true)
      // The epoch expires even with no active threads. Renew the empty lease too.
      renewal=setInterval(()=>snapshot(true),10_000).unref()
    },
    changed() {
      if (!epoch || timer) return
      timer=setTimeout(()=>{timer=undefined;snapshot()},120).unref()
    },
    stop,
  }
}
