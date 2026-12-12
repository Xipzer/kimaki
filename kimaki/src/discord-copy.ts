// Fork (Vocorum Discord copy switch, docs/discord-copy.md on the hub): where the hub's owner turned the copy off,
// this machine's Discord-side Kimaki posts nothing and adopts nothing; the session works on the hub thread only.
//
//   hub-side bot: GET /hub/discord-copy at start, gateway DISCORD_COPY_UPDATE on each change
//        ─▶ lock route `copy.settings` of the Discord-side bot (same body)
//   Discord-side bot: copyAllowed(thread) ─▶ adoption (mirror.ts), effects (effects.ts), typed messages (ingress.ts)
//
// A thread with no entry follows its channel, a channel follows the hub. The last settings received are kept
// (<dataDir>/discord-copy.json) and hold while the hub does not answer, also across restarts; only a bot that never
// had any counts as on.
// Ids are the hub's: the same as Discord's for imported channels and their threads; a Discord thread this bot made
// for a hub thread keeps the hub ids it was made for (<dataDir>/hub-threads.json).

import fs from 'node:fs'
import path from 'node:path'
import { Events } from 'discord.js'

import { oc, readMarker, type Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { fanOutToPeers } from './mirror.ts'
import { readState, saveState } from './fork-state.ts'

const logger = createLogger('COPY')

export type CopySettings = { hub: boolean; channels: Record<string, boolean> }
type HubIds = { thread: string; channel: string | null }

// By data dir: one per bot process, and the same for a bot and its handle.
const state = new Map<string, { settings: CopySettings | null; map: Map<string, HubIds> | null }>()
function of(bot: Pick<Bot, 'dataDir'>) {
  const key = path.resolve(bot.dataDir)
  let entry = state.get(key)
  if (!entry) state.set(key, (entry = { settings: loadSaved(bot.dataDir), map: null }))
  return entry
}

export function parseCopySettings(value: unknown): CopySettings | null {
  if (!value || typeof value !== 'object') return null
  const { hub, channels } = value as { hub?: unknown; channels?: unknown }
  if (typeof hub !== 'boolean') return null
  const entries = channels && typeof channels === 'object' ? Object.entries(channels as Record<string, unknown>) : []
  return { hub, channels: Object.fromEntries(entries.filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) }
}

export function resolveCopy(settings: CopySettings | null, { thread, channel }: { thread: string | null; channel: string | null }): boolean {
  if (!settings) return true
  if (thread && thread in settings.channels) return settings.channels[thread]!
  if (channel && channel in settings.channels) return settings.channels[channel]!
  return settings.hub
}

const settingsFile = (dataDir: string) => path.join(dataDir, 'discord-copy.json')
function loadSaved(dataDir: string): CopySettings | null {
  try {
    return parseCopySettings(readState(settingsFile(dataDir)))
  } catch {
    return null
  }
}

const mapFile = (dataDir: string) => path.join(dataDir, 'hub-threads.json')
function hubMap(bot: Pick<Bot, 'dataDir'>): Map<string, HubIds> {
  const entry = of(bot)
  if (!entry.map) {
    try {
      entry.map = new Map(Object.entries(readState(mapFile(bot.dataDir)) as Record<string, HubIds>))
    } catch {
      entry.map = new Map()
    }
  }
  return entry.map
}

// The Discord thread this bot made for a hub thread (mirror.ts adoption).
// The hub is told at once (copy.pairs), so it never takes that thread for a second one of its own.
export function rememberHubThread(bot: Pick<Bot, 'dataDir' | 'peerDataDirs'>, discordThread: string, hub: HubIds, { tell = true }: { tell?: boolean } = {}): void {
  const map = hubMap(bot)
  if (discordThread === hub.thread) return
  const known = map.get(discordThread)?.thread === hub.thread
  map.set(discordThread, hub)
  saveState(mapFile(bot.dataDir), Object.fromEntries(map))
  if (tell && !known) fanOutToPeers(bot, 'copy.pairs', { copies: [{ copy: discordThread, thread: hub.thread }] })
}

// Fork (Vocorum item 32): which Discord thread copies which hub thread (PUT /hub/mirror/thread-copies). Without it
// the hub's nightly import took the Discord copy of a session started in Vocorum for a thread of its own.
export type ThreadCopy = { copy: string; thread: string }

// Discord side, for `copy.pairs.read`: every pair this bot knows, the older ones learned from session markers.
export async function knownCopies(bot: Bot): Promise<ThreadCopy[]> {
  await learnHubThreads(bot)
  return [...hubMap(bot)].map(([copy, hub]) => ({ copy, thread: hub.thread }))
}

// Hub side: tell the hub. A pair it refuses (a thread it does not know or not of our servers, a copy in another channel)
// is left out, not the rest.
export async function sendCopies(bot: Pick<Bot, 'hubGateway' | 'token'>, copies: readonly ThreadCopy[]): Promise<number> {
  if (!bot.hubGateway || copies.length === 0) return 0
  const put = async (batch: readonly ThreadCopy[]) => {
    const response = await fetch(`${bot.hubGateway}/hub/mirror/thread-copies`, {
      method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ copies: batch }), signal: AbortSignal.timeout(30_000),
    }).catch(() => null)
    const body = (await response?.json().catch(() => null)) as { added?: unknown; message?: unknown; error?: unknown } | null
    const said = String(body?.message ?? body?.error ?? '')
    return { response, added: typeof body?.added === 'number' ? body.added : 0, said }
  }
  let added = 0
  for (let at = 0; at < copies.length; at += 1000) {
    const batch = copies.slice(at, at + 1000)
    const sent = await put(batch)
    if (sent.response?.ok) { added += sent.added; continue }
    // A hub from before the route.
    if (sent.response?.status === 404 && !/thread/i.test(sent.said)) {
      logger.warn('this hub takes no thread copies yet')
      return added
    }
    if (![403, 404, 409].includes(sent.response?.status ?? 0)) { logger.warn(`thread copies not sent: ${sent.response?.status ?? 'no answer'} ${sent.said.slice(0, 120)}`); return added }
    for (const pair of batch) {
      const one = await put([pair])
      if (one.response?.ok) added += one.added
      else logger.warn(`thread copy ${pair.copy} of ${pair.thread} refused: ${one.response?.status ?? 'no answer'} ${one.said.slice(0, 120)}`)
    }
  }
  return added
}

// Hub side, after each hello: every pair the Discord-side bot knows (the first start sends the older ones too).
export async function syncCopies(bot: Bot): Promise<void> {
  if (!bot.hubGateway) return
  for (const dir of bot.peerDataDirs) {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) continue
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/copy.pairs.read`, {
      method: 'POST', headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(120_000),
    }).catch(() => null)
    const body = response?.ok ? ((await response.json().catch(() => null)) as { data?: unknown } | null) : null
    const copies = Array.isArray(body?.data) ? body.data.filter((p): p is ThreadCopy => !!p && typeof p === 'object' && typeof (p as ThreadCopy).copy === 'string' && typeof (p as ThreadCopy).thread === 'string') : []
    if (copies.length === 0) continue
    const added = await sendCopies(bot, copies)
    logger.log(`thread copies: ${copies.length} known, ${added} new on the hub`)
  }
}

// Discord side: may this Discord thread (or channel) show anything?
export function copyAllowed(bot: Pick<Bot, 'dataDir' | 'discord' | 'hubGateway'>, discordId: string): boolean {
  if (bot.hubGateway) return true
  const settings = of(bot).settings
  if (!settings) return true
  const known = hubMap(bot).get(discordId)
  if (known) return resolveCopy(settings, known)
  const channel = bot.discord.channels.cache.get(discordId)
  const parent = channel && 'parentId' in channel && channel.isThread() ? channel.parentId : null
  return resolveCopy(settings, channel?.isThread() ? { thread: discordId, channel: parent } : { thread: null, channel: discordId })
}

export function copyAllowedForHub(bot: Pick<Bot, 'dataDir'>, ids: HubIds): boolean {
  return resolveCopy(of(bot).settings, ids)
}

// Discord side: new settings from the hub-side bot. More copy than before: sessions skipped so far may be adopted.
export async function applyCopySettings(bot: Bot, settings: CopySettings): Promise<{ applied: true }> {
  const before = of(bot).settings
  if (JSON.stringify(before) === JSON.stringify(settings)) return { applied: true }
  saveState(settingsFile(bot.dataDir), settings)
  of(bot).settings = settings
  logger.log(`Discord copy: hub ${settings.hub ? 'on' : 'off'}, ${Object.values(settings.channels).filter((on) => !on).length} channel(s) or thread(s) off`)
  if (before && JSON.stringify(before) !== JSON.stringify(settings)) bot.eventLoop.reconsiderIgnored?.()
  if (!settings.hub || Object.values(settings.channels).includes(false)) void learnHubThreads(bot)
  return { applied: true }
}

// Discord threads made for hub threads before hub-threads.json existed: their hub ids are in the session marker.
const checked = new WeakMap<Bot,Map<string,string>>()
async function learnHubThreads(bot: Bot): Promise<void> {
  const bindings = checked.get(bot) ?? new Map<string,string>()
  checked.set(bot, bindings)
  const map = hubMap(bot)
  const { roots } = bot.store.getState()
  for (const [thread, sessionId] of Object.entries(roots)) {
    if (map.has(thread) || bindings.get(thread) === sessionId) continue
    const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
    if (info instanceof Error) continue
    bindings.set(thread, sessionId)
    const marker = readMarker(info.metadata)
    const peerThread = marker?.fields['threadId']
    const peerChannel = marker?.fields['channelId']
    if (marker?.dataDir && bot.peerDataDirs.includes(path.resolve(marker.dataDir)) && typeof peerThread === 'string' && peerThread !== thread) {
      rememberHubThread(bot, thread, { thread: peerThread, channel: typeof peerChannel === 'string' ? peerChannel : null }, { tell: false })
    }
  }
}

// Hub side: read the settings and pass every change on to the Discord-side bot.
export function startCopySettings(bot: Bot): () => void {
  if (!bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const hub = bot.hubGateway
  const send = (settings: CopySettings) => fanOutToPeers(bot, 'copy.settings', { settings })
  const load = async () => {
    const response = await fetch(`${hub}/hub/discord-copy`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null)
    const settings = response?.ok ? parseCopySettings(await response.json().catch(() => null)) : null
    if (settings) send(settings)
    else logger.warn(`Discord copy settings not read (${response ? `HTTP ${response.status}` : 'no answer'}); the Discord side keeps its last ones`)
  }
  void load()
  // Each reconnect may have missed an update.
  const onReady = () => void load()
  const onRaw = (packet: { t?: string; d?: unknown }) => {
    if (packet.t !== 'DISCORD_COPY_UPDATE') return
    const settings = parseCopySettings(packet.d)
    if (settings) send(settings)
  }
  bot.discord.on(Events.ShardResume, onReady)
  bot.discord.on(Events.Raw, onRaw)
  const timer = setInterval(() => void load(), 15 * 60_000)
  return () => {
    clearInterval(timer)
    bot.discord.off(Events.ShardResume, onReady)
    bot.discord.off(Events.Raw, onRaw)
  }
}

// Discord side at start: ask the hub-side bot (it may have started first).
export async function pullCopySettings(bot: Bot): Promise<void> {
  if (bot.hubGateway) return
  for (const dir of bot.peerDataDirs) {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) continue
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/copy.read`, {
      method: 'POST', headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15_000),
    }).catch(() => null)
    const body = response?.ok ? ((await response.json().catch(() => null)) as { data?: unknown } | null) : null
    const settings = parseCopySettings(body?.data)
    if (settings) return void applyCopySettings(bot, settings)
  }
}

// Hub side, for `copy.read`: the settings as the hub has them now.
export async function readCopySettings(bot: Bot): Promise<CopySettings | null> {
  if (!bot.hubGateway) return of(bot).settings
  const response = await fetch(`${bot.hubGateway}/hub/discord-copy`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null)
  return response?.ok ? parseCopySettings(await response.json().catch(() => null)) : null
}
