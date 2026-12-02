// Fork: the bot keeps the saved provider logins of its OpenCode renewed.
//
//   every 4 min ─▶ RPC kimaki-logins/keepalive (plugin/anthropic) ─▶ { logins: [{ label, state }] }
//
// The plugin renews a token that is due; it also has its own timer. But OpenCode only loads a
// plugin for a folder in use, so on a machine where no session runs nothing would start a round:
// this call does, from the bot's data folder, and it tells the log when a login stops or works again.

import { oc, type Bot } from './bot.ts'
import { createLogger } from './logger.ts'

const logger = createLogger('LOGINS')

const FIRST_MS = 30_000
const EVERY_MS = 4 * 60_000

type Login = { integration: string; label: string; state: 'ok' | 'dead' | 'unreachable'; error?: string }

export function startLoginKeepalive(bot: Bot, { firstMs = FIRST_MS, everyMs = EVERY_MS }: { firstMs?: number; everyMs?: number } = {}): () => void {
  const known = new Map<string, Login['state']>()
  let unavailable = false
  const round = async () => {
    const result = await oc(bot, 'logins keepalive', (client) => client.rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location: { directory: bot.dataDir }, input: {} }))
    if (result instanceof Error) {
      // An OpenCode still running an older plugin has no such RPC: say it once.
      if (!unavailable) logger.warn('login keepalive is not available yet', result)
      unavailable = true
      return
    }
    unavailable = false
    const logins: Login[] = Array.isArray(result.output?.logins) ? result.output.logins : []
    for (const login of logins) {
      const key = `${login.integration}/${login.label}`
      const before = known.get(key)
      known.set(key, login.state)
      if (before === login.state) continue
      if (login.state === 'dead') logger.warn(`the ${login.integration} login "${login.label}" can no longer renew and needs a new sign-in: ${login.error ?? ''}`)
      else if (login.state === 'unreachable') logger.warn(`the ${login.integration} login "${login.label}" could not be renewed right now: ${login.error ?? ''}`)
      else if (before) logger.log(`the ${login.integration} login "${login.label}" works again`)
    }
  }
  const first = setTimeout(() => void round(), firstMs)
  const timer = setInterval(() => void round(), everyMs)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
