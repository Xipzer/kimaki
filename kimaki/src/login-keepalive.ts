// Fork: the bot keeps the saved provider logins of its OpenCode renewed.
//
//   every 4 min ─▶ RPC kimaki-logins/keepalive (plugin/anthropic) ─▶ { logins: [{ label, state }] }
//
// The plugin renews a token that is due; it also has its own timer. But OpenCode only loads a
// plugin for a folder in use, so on a machine where no session runs nothing would start a round:
// this call does, from the bot's data folder, and it tells the log when a login stops or works again.
// With KIMAKI_LOGIN_ALERT_CHANNEL set it also tells the person, once per login, in a thread of that channel.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { oc, type Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'

const logger = createLogger('LOGINS')

const FIRST_MS = 30_000
const EVERY_MS = 4 * 60_000
// OpenCode loads the plugin for a folder a moment after the first call names it, so the first call
// of a folder finds no RPC yet: ask again shortly, not at the next round four minutes on.
const RETRY_MS = 10_000
const RETRIES = 3

export type Login = { integration: string; label: string; state: 'ok' | 'dead' | 'unreachable'; error?: string }

// What to tell the person, once per login: that it needs a new sign-in, and later that it works again.
// `alerted` holds the logins already reported as dead (kept on disk, so a restart does not repeat them).
export function loginAlerts({ logins, alerted, machine }: { logins: readonly Login[]; alerted: readonly string[]; machine: string }): { posts: Array<{ text: string; mention: boolean }>; alerted: string[] } {
  const next = new Set(alerted)
  const posts: Array<{ text: string; mention: boolean }> = []
  for (const login of logins) {
    const key = `${login.integration}/${login.label}`
    if (login.state === 'dead' && !next.has(key)) {
      next.add(key)
      posts.push({ text: `The ${login.integration} login "${login.label}" on ${machine} can no longer renew and needs a new sign-in (/login). It is skipped until then.`, mention: true })
    } else if (login.state === 'ok' && next.has(key)) {
      next.delete(key)
      posts.push({ text: `The ${login.integration} login "${login.label}" on ${machine} works again.`, mention: false })
    }
  }
  // A login that was removed or renamed is no longer waiting for anything.
  for (const key of [...next]) if (!logins.some((login) => `${login.integration}/${login.label}` === key)) next.delete(key)
  return { posts, alerted: [...next].sort() }
}

// What the last round found per login (`<integration>/<label>`), by the bot's data folder: the
// usage report reads it (account-usage.ts).
const states = new Map<string, Map<string, Login['state']>>()
export const loginState = (dataDir: string, key: string): Login['state'] | undefined => states.get(dataDir)?.get(key)

export function startLoginKeepalive(bot: Bot, { firstMs = FIRST_MS, everyMs = EVERY_MS, retryMs = RETRY_MS }: { firstMs?: number; everyMs?: number; retryMs?: number } = {}): () => void {
  const known = new Map<string, Login['state']>()
  states.set(bot.dataDir, known)
  let unavailable = false
  let stopped = false
  // KIMAKI_LOGIN_ALERT_CHANNEL: a project channel of this bot where a dead login is reported, in its
  // own thread. KIMAKI_LOGIN_ALERT_USER: who is added to that thread. Unset: the log only.
  const channelId = process.env['KIMAKI_LOGIN_ALERT_CHANNEL'] || null
  const userId = process.env['KIMAKI_LOGIN_ALERT_USER'] || null
  const alertFile = path.join(bot.dataDir, 'login-alerts.json')
  const readAlerted = (): string[] => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(alertFile, 'utf8'))
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  }
  const alert = async (logins: readonly Login[]) => {
    if (!channelId) return
    const before = readAlerted()
    const { posts, alerted } = loginAlerts({ logins, alerted: before, machine: os.hostname() })
    for (const post of posts) {
      const sent = await send(bot, { channelId, prompt: post.text, notifyOnly: true, ...(post.mention && userId && { user: [userId] }) }, { localOnly: true })
      // Not posted: left as it was, so the next round tries again.
      if (sent instanceof Error) return logger.warn('login alert', sent)
    }
    if (alerted.join('\n') !== before.join('\n')) fs.writeFileSync(alertFile, JSON.stringify(alerted), { mode: 0o600 })
  }
  const call = () => oc(bot, 'logins keepalive', (client) => client.rpc.call({ rpcID: 'kimaki-logins', method: 'keepalive', location: { directory: bot.dataDir }, input: {} }))
  const round = async () => {
    let result = await call()
    for (let attempt = 0; result instanceof Error && attempt < RETRIES && !stopped; attempt++) {
      await sleep(retryMs, undefined, { ref: false })
      result = await call()
    }
    if (stopped) return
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
    await alert(logins).catch((error: Error) => logger.warn('login alert', error))
  }
  const first = setTimeout(() => void round(), firstMs)
  const timer = setInterval(() => void round(), everyMs)
  first.unref()
  timer.unref()
  return () => {
    stopped = true
    clearTimeout(first)
    clearInterval(timer)
  }
}
