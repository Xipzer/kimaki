// Fork: a directory of the agents this machine runs (`kimaki agents list`), for a person and for
// agents that route work: one row per session thread, with what it is for and whether to disturb it.
//
//   thread_sessions ─▶ session (title, last use, routine) ─▶ status   busy | waiting | idle
//   role files (this bot's and its peers')               ─▶ role      the one line set with `kimaki session role`
//   the session's last answer                             ─▶ contextTokens  what the next turn carries
//
// A session that both bots of a machine show (Discord and a Vocorum hub) is one row: ask either bot.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { oc, readMarker, type Bot } from './bot.ts'
import { DbError } from './errors.ts'
import { queuedItems } from './queue.ts'

export type AgentRow = {
  thread: string
  session: string
  name: string
  role: string | null
  machine: string
  // The folder the session works in.
  project: string
  // live: working or with messages queued. routine: a scheduled routine started it. done: its thread is archived.
  lifecycle: 'live' | 'routine' | 'done' | 'idle'
  // busy: a run is going (add `queue` to a message, or it interrupts). waiting: it asked the person something.
  status: 'busy' | 'waiting' | 'idle'
  // The size of the context its next turn starts with (the last answer's input, output and cache), null before the first answer.
  contextTokens: number | null
  lastActive: string
  url: string | null
}

const ROLES_FILE = 'thread-roles.json'

function readRoles(dataDir: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, ROLES_FILE), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}
  } catch {
    return {}
  }
}

// Kept by session, which both chats of a mirrored session share (their thread ids can differ).
export function saveRole(dataDir: string, sessionId: string, role: string | null): void {
  const roles = readRoles(dataDir)
  if (role === null) delete roles[sessionId]
  else roles[sessionId] = role
  fs.writeFileSync(path.join(dataDir, ROLES_FILE), JSON.stringify(roles), { mode: 0o600 })
}

export function lifecycleOf({ status, queued, routine, archived }: { status: AgentRow['status']; queued: number; routine: boolean; archived: boolean }): AgentRow['lifecycle'] {
  if (archived) return 'done'
  if (status === 'busy' || queued > 0) return 'live'
  return routine ? 'routine' : 'idle'
}

export function contextOf(tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } | null | undefined): number | null {
  return tokens ? tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write : null
}

export async function listAgents(bot: Bot, { all = false }: { all?: boolean } = {}): Promise<Error | AgentRow[]> {
  const bound = await bot.db.query.thread_sessions.findMany({ columns: { thread_id: true, session_id: true } }).catch((cause) => new DbError({ operation: 'read threads', cause }))
  if (bound instanceof Error) return bound
  const [active, forms, permissions] = await Promise.all([
    oc(bot, 'session.active', (client) => client.session.active()),
    oc(bot, 'form.list', (client) => client.form.list()),
    oc(bot, 'permission.request.list', (client) => client.permission.request.list()),
  ])
  if (active instanceof Error) return active
  const waiting = new Set([...(forms instanceof Error ? [] : forms.data.map((form) => form.sessionID)), ...(permissions instanceof Error ? [] : permissions.data.map((request) => request.sessionID))])
  const roles = Object.assign({}, ...[...bot.peerDataDirs, bot.dataDir].map(readRoles)) as Record<string, string>
  const { threads, roots } = bot.store.getState()
  const machine = os.hostname()
  const hub = bot.hubGateway !== null

  const rows = await Promise.all(bound.map(async ({ thread_id: thread, session_id: session }): Promise<AgentRow | null> => {
    // A binding the bot no longer serves (its session was replaced by /resume or a reset).
    if (roots[thread] !== session) return null
    const channel = bot.discord.channels.cache.get(thread)
    // Threads still open are in the cache from the start; an archived one is not, or says so.
    const archived = channel?.isThread() ? channel.archived === true : true
    // A coordinator channel is not a thread: one long session that is never done.
    const coordinator = channel !== undefined && !channel.isThread()
    if (archived && !coordinator && !all) return null
    const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: session }))
    if (info instanceof Error || info.parentID) return null
    const last = await oc(bot, 'message.list', (client) => client.message.list({ sessionID: session, type: 'assistant', order: 'desc', limit: 5 }))
    const answer = last instanceof Error ? undefined : last.data.find((message) => message.type === 'assistant' && message.tokens)
    const status: AgentRow['status'] = waiting.has(session) ? 'waiting' : session in active ? 'busy' : 'idle'
    const view = threads[thread]
    const marker = readMarker(info.metadata)
    return {
      thread,
      session,
      name: (channel && 'name' in channel && channel.name) || info.title || 'Untitled',
      role: roles[session] ?? null,
      machine,
      project: info.location.directory,
      lifecycle: lifecycleOf({ status, queued: view ? queuedItems(view).length : 0, routine: marker?.fields['taskId'] !== undefined, archived: archived && !coordinator }),
      status,
      contextTokens: answer?.type === 'assistant' ? contextOf(answer.tokens) : null,
      // A session at work is active now; else when it last finished a run.
      lastActive: new Date(status === 'busy' ? Date.now() : (info.time.idle ?? info.time.updated)).toISOString(),
      // A Vocorum thread has no address a link outside the app can open.
      url: !hub && channel && 'guildId' in channel && channel.guildId ? `https://discord.com/channels/${channel.guildId}/${thread}` : null,
    }
  }))
  return rows.filter((row): row is AgentRow => row !== null).sort((a, b) => b.lastActive.localeCompare(a.lastActive))
}
