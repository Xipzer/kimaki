// Fork: one session, two chats. Two Kimaki processes on one machine share its OpenCode
// service: one on Discord, one on a Vocorum hub (`--peer-data-dir` names the other).
// The session is the shared key; each process renders it in its own thread.
//
//   Discord Kimaki ──prompt (metadata.discord.home "Discord")──▶ OpenCode session ◀── Vocorum Kimaki
//         ▲                                                          │
//         └──────────── both render every event in their thread ◀────┘
//
// - A session one side starts is unknown to the other; on its first event the other side
//   adopts it here: the thread with the same ID when the hub imported it, else a new thread
//   in the channel with the same ID or in its project channel for the directory.
// - The side that started a session keeps its marker and instructions (isPeerMarker).
// - A prompt typed on the other side shows as `» **user (Vocorum):** text` (queue.ts inputFields).
//
// On a Vocorum hub (hubUrl set) the hub side also uses the hub's mirror API, so ids match Discord:
//   start:    PUT /hub/mirror/guilds/:id and /channels/:id for the peer's project channels, then
//             copies their channel_directories rows (syncPeerChannels)
//   adoption: PUT /hub/mirror/channels/:threadId creates the Discord thread's twin with its id
//   prompts:  PUT /hub/mirror/messages/:id shows a Discord-typed prompt as the person's own
//             message (never delivered to hub bots) instead of the echo line (mirrorPrompt)
//   routines: PUT /hub/mirror/routines, read-only, at start and when they change (watchPeerRoutines)

import fs from 'node:fs'
import path from 'node:path'

import { createClient } from '@libsql/client'
import { MessageFlags } from 'discord-api-types/v10'
import { ActivityType, ChannelType, Events, Routes, type AnyThreadChannel, type DMChannel, type NonThreadGuildBasedChannel } from 'discord.js'

import { oc, readMarker, textChannel, type Bot, type SessionMarker } from './bot.ts'
import { discordSource, getJson } from './hub-icons.ts'
import { hubJson, hubRequest } from './hub-sender.ts'
import { isCaptionlessUpload, replayPeerMedia, type MirroredPrompt } from './queue.ts'
import { hubHasUpload, originalImageType, readIngressFile } from './mirror-files.ts'
import { attachmentName, sourceId } from './voice-note.ts'
import { createLogger } from './logger.ts'
import { heldRoutineReceipts } from './held-routine.ts'
import * as schema from './schema.ts'
import { channelForDirectory } from './sessions.ts'
import { copyAllowedForHub, rememberHubThread } from './discord-copy.ts'
import { isBusy, type ThreadEvent } from './thread-reducer.ts'

const logger = createLogger('MIRROR')

export function isPeerMarker(bot: Pick<Bot, 'peerDataDirs'>, marker: SessionMarker | null): boolean {
  return Boolean(marker?.dataDir && bot.peerDataDirs.includes(path.resolve(marker.dataDir)))
}

// Binds a root session a peer started to a thread here; returns the thread, or null when
// the session is not a peer's. `held`: its events so far; a new session starts from them.
export async function adoptPeerSession(bot: Bot, { sessionId, held }: { sessionId: string; held: readonly ThreadEvent[] }): Promise<string | null> {
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: sessionId }))
  if (info instanceof Error) {
    logger.warn(`cannot read session ${sessionId}`, info)
    return null
  }
  const marker = readMarker(info.metadata)
  if (info.parentID || !isPeerMarker(bot, marker)) return null
  const peerThread = typeof marker?.fields['threadId'] === 'string' ? marker.fields['threadId'] : null
  const peerChannel = typeof marker?.fields['channelId'] === 'string' ? marker.fields['channelId'] : null
  // Coordinator channels are one long session per channel: not mirrored.
  if (!peerThread || peerThread === peerChannel) return null
  // Fork (discord-copy.ts): the hub's owner turned the Discord copy off here.
  if (!bot.hubUrl && !copyAllowedForHub(bot, { thread: peerThread, channel: peerChannel })) {
    logger.log(`session ${sessionId} stays on the hub: the Discord copy is off for thread ${peerThread}`)
    return null
  }
  const isNew = held[0]?.type === 'session.created'
  const directory = info.location.directory
  const title = (info.title ?? 'Untitled').replace(/\s+/g, ' ').slice(0, 100)

  // Same IDs when the hub imported the channel: it is one of this side's project channels too.
  const known = peerChannel
    ? await bot.db.query.channel_directories.findFirst({ where: { channel_id: peerChannel } }).catch(() => undefined)
    : undefined
  // On a hub, the Discord thread's twin gets the same id.
  if (known && bot.hubUrl) {
    await hubPut(bot, `/hub/mirror/channels/${peerThread}`, { id: peerThread, guild_id: known.guild_id, type: 11, name: title, parent_id: known.channel_id })
  }
  const same = known ? await bot.discord.channels.fetch(peerThread).catch(() => null) : null
  const bound = same?.isThread() && same.parentId === known?.channel_id ? { thread: same, channelId: same.parentId, created: false } : await (async () => {
    const channelId = known ? known.channel_id : await channelForDirectory(bot, directory)
    if (channelId instanceof Error) return channelId
    const channel = await textChannel(bot, channelId)
    if (channel instanceof Error) return channel
    const thread = await channel.threads.create({ name: title, autoArchiveDuration: 1440 }).catch((cause: Error) => cause)
    if (thread instanceof Error) return thread
    return { thread, channelId, created: true }
  })()
  if (bound instanceof Error) {
    logger.warn(`no thread for session ${sessionId}`, bound)
    return null
  }
  const threadId = bound.thread.id
  if (!bot.hubUrl && bound.created) rememberHubThread(bot, threadId, { thread: peerThread, channel: peerChannel })
  const saved = await bot.db
    .insert(schema.thread_sessions)
    .values({ thread_id: threadId, session_id: sessionId, source: 'kimaki' })
    .onConflictDoUpdate({ target: schema.thread_sessions.thread_id, set: { session_id: sessionId } })
    .catch((cause: Error) => cause)
  if (saved instanceof Error) {
    logger.warn(`cannot save the thread of session ${sessionId}`, saved)
    return null
  }
  // An older session in a new thread shows its history; an imported thread already has it.
  const history = !isNew && bound.created
    ? await oc(bot, 'message.list', (client) => client.message.list({ sessionID: sessionId, order: 'desc', limit: 100 }))
    : null
  const importedPeer = !isNew && !bound.created && bot.hubUrl && bot.home ? peerThread : null
  const first: ThreadEvent[] = isNew
    ? [...held]
    : history && !(history instanceof Error)
      ? [{ type: 'kimaki.replay', messages: [...history.data].reverse(), ...(bot.hubUrl && { mirrorFromThread: peerThread }), note: '-# Mirrored session: messages here and in the other chat reach the same agent.' }]
      : importedPeer ? heldRoutineReceipts(held, sessionId, importedPeer, bot.home) : []
  await bot.eventLoop.bind({ threadId, sessionId, channelId: bound.channelId, directory, isNew, first })
  if (!isNew) {
    // An imported same-ID thread skips history. An upload delivered during adoption
    // may already be gone from the inbox too. Copy the held source without re-enqueueing it.
    if (bot.hubUrl && bot.home) {
      for (const e of held) {
        if (e.type !== 'session.inbox.enqueued' || e.data.sessionID !== sessionId || e.data.item.type !== 'user') continue
        const effect = replayPeerMedia(e.data.item.payload, { threadId: peerThread, home: bot.home })
        if (effect && isCaptionlessUpload(effect.mirror)) bot.effects.run(threadId, [effect])
      }
    }
    const hydrated = await bot.eventLoop.syncThread(threadId, importedPeer)
    if (hydrated instanceof Error) logger.warn(`hydrate ${threadId}`, hydrated)
  }
  logger.log(`mirrored session ${sessionId} in thread ${threadId}${bound.created ? '' : ' (same ID)'}`)
  return threadId
}

// `body`: JSON, or a FormData (multipart) or raw bytes as is.
async function hubPut(bot: Pick<Bot, 'hubUrl' | 'token' | 'outbox'>, pathname: string, body: unknown): Promise<boolean> {
  if (!bot.hubUrl) return false
  const raw = body instanceof FormData || body instanceof Uint8Array
  if (bot.outbox) return (await bot.outbox.put(pathname, 'PUT', raw ? body : JSON.stringify(body))).ok
  const response = await hubRequest(bot.token, `${bot.hubUrl}${pathname}`, {
    method: 'PUT',
    headers: { ...(!raw && { 'content-type': 'application/json' }), ...(body instanceof Uint8Array && { 'content-type': 'application/octet-stream' }) },
    body: raw ? (body as FormData | Uint8Array) : JSON.stringify(body),
  }, 30_000).catch((error: Error) => error)
  if (response instanceof Error || !response.ok) {
    logger.warn(`hub PUT ${pathname} failed: ${response instanceof Error ? response.message : `${response.status} ${(await response.text().catch(() => '')).slice(0, 200)}`}`)
    return false
  }
  return true
}

const DISCORD_EPOCH = 1_420_070_400_000

// The two IDs, never a path from prompt metadata, locate the original transcription download.
function voiceSource(dir: string, messageId: string, id: string) {
  return sourceId.test(messageId) && sourceId.test(id) ? path.join(dir, 'attachments', messageId, `voice-${id}`) : null
}

export async function cacheVoiceSource(dir: string, messageId: string, id: string, audio: Buffer) {
  const file = voiceSource(dir, messageId, id)
  if (!file || !audio.length) return
  const tmp = `${file}.${crypto.randomUUID()}.tmp`
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    .then(() => fs.promises.writeFile(tmp, audio, { mode: 0o600, flag: 'wx' }))
    .then(() => fs.promises.rename(tmp, file))
    .catch(async () => {
      logger.warn(`voice source unavailable for mirror of ${messageId}; keeping the transcript`)
      await fs.promises.unlink(tmp).catch(() => undefined)
    })
}

type HubMirror = Pick<Bot, 'hubUrl' | 'token' | 'peerDataDirs' | 'outbox'>
type Upload = { id: string; filename: string; content_type?: string; duration_secs?: number; data: Buffer }

async function voiceUpload(bot: HubMirror, prompt: MirroredPrompt): Promise<Upload | null> {
  const note = prompt.voiceNote
  if (!note?.attachment) return null
  const { id, name, contentType } = note.attachment
  for (const dir of bot.peerDataDirs) {
    const file = voiceSource(dir, prompt.messageId, id)
    if (!file) continue
    const data = await fs.promises.readFile(file).catch(() => null)
    if (data?.length) return { id, filename: attachmentName(name), content_type: contentType, ...(note.durationSecs !== undefined && { duration_secs: note.durationSecs }), data }
  }
  return null
}

// Create, replay and edit use one writer. Only metadata describing actual multipart bytes gets a file ID.
async function putPrompt(bot: HubMirror, threadId: string, prompt: MirroredPrompt, edited: string | null) {
  const note = prompt.voiceNote
  const captionless = isCaptionlessUpload(prompt)
  if (captionless && !edited && await hubHasUpload(bot, threadId, prompt)) return true
  const audio = await voiceUpload(bot, prompt)
  const files: Upload[] = []
  // Transcript-only fallback: no other attachment can stand in for the missing recording.
  for (const [index, file] of (note && !audio ? [] : prompt.files).entries()) {
    const data = captionless ? await readIngressFile(bot.peerDataDirs, prompt.messageId, index, file) : await fs.promises.readFile(file.path).catch(() => null)
    if (captionless && !data) {
      logger.warn(`missing original file for captionless mirror ${prompt.messageId}`)
      return false // A blank message or a partial set of uploads is not a successful copy.
    }
    if (data) {
      const type = file.contentType ?? (captionless ? originalImageType(data) : undefined)
      files.push({ id: file.id ?? String(index), filename: attachmentName(file.name), ...(type && { content_type: type }), data })
    }
  }
  if (audio) files.push(audio)
  const voice = { ...(note?.durationSecs !== undefined && { duration_secs: note.durationSecs }), ...(audio && { attachment_id: audio.id }) }
  const payload = {
    id: prompt.messageId,
    channel_id: threadId,
    author: { id: prompt.userId, username: prompt.username },
    content: prompt.text,
    timestamp: new Date(Number(BigInt(prompt.messageId) >> 22n) + DISCORD_EPOCH).toISOString(),
    ...(edited && { edited_timestamp: edited }),
    type: 0,
    ...(note && { flags: MessageFlags.IsVoiceMessage, ...(Object.keys(voice).length > 0 && { voice_note: voice }) }),
    attachments: files.map(({ data, ...info }) => ({ ...info, size: data.length })),
  }
  const route = `/hub/mirror/messages/${prompt.messageId}`
  if (!files.length) return hubPut(bot, route, payload)
  const form = new FormData()
  form.append('payload_json', JSON.stringify(payload))
  files.forEach((file, index) => form.append(`files[${index}]`, new Blob([new Uint8Array(file.data)], { type: file.content_type ?? 'application/octet-stream' }), file.filename))
  return hubPut(bot, route, form)
}

// Prompts this process put into the hub, for their later edit or delete on Discord.
const mirroredPrompts = new Map<string, { threadId: string; prompt: MirroredPrompt; edited: string | null; written: Promise<boolean> }>()

// Attachments go as multipart (payload_json + files[n]) so the hub keeps the files.
export function mirrorPrompt(bot: HubMirror) {
  return (threadId: string, prompt: MirroredPrompt) => {
    const prev = mirroredPrompts.get(prompt.messageId)
    // Retry with the latest transcript, even if the original is replayed after an edit.
    const copy = prev?.edited && prev.prompt.voiceNote ? prev : { threadId, prompt, edited: null }
    const write = () => putPrompt(bot, copy.threadId, copy.prompt, copy.edited)
    const written = prev ? prev.written.then(write) : write()
    mirroredPrompts.set(prompt.messageId, { ...copy, written })
    if (mirroredPrompts.size > 500) mirroredPrompts.delete(mirroredPrompts.keys().next().value!)
    return written
  }
}

// Hub side at start: the peer's project channels exist here with the same ids and directories.
// Guild names and missing channels come from Discord with this machine's own Discord bot.
export async function syncPeerChannels(bot: Bot): Promise<void> {
  if (!bot.hubUrl) return
  type Row = { channel_id: string; directory: string; channel_type: string; guild_id: string | null }
  const rows: Row[] = []
  for (const dir of bot.peerDataDirs) {
    const client = createClient({ url: `file:${path.join(dir, 'kimaki.db')}` })
    const read = await client.execute("SELECT channel_id, directory, channel_type, guild_id FROM channel_directories WHERE channel_type = 'text'").catch((error: Error) => error)
    client.close()
    if (read instanceof Error) {
      logger.warn(`cannot read the project channels of ${dir}`, read)
      continue
    }
    for (const row of read.rows) rows.push({ channel_id: String(row['channel_id']), directory: String(row['directory']), channel_type: String(row['channel_type']), guild_id: row['guild_id'] ? String(row['guild_id']) : null })
  }
  const mine = new Set((await bot.db.query.channel_directories.findMany().catch(() => [])).map((row) => row.channel_id))
  const missing = rows.filter((row) => !mine.has(row.channel_id))
  if (missing.length === 0) return
  const source = await discordSource(bot.peerDataDirs)
  const discordApi = 'https://discord.com/api/v10'
  const headers = source ? { authorization: `Bot ${source.token}`, 'user-agent': 'DiscordBot (https://github.com/remorses/kimaki, 1)' } : null
  const joined = new Set<string>()
  let added = 0
  for (const row of missing) {
    // Older rows have no guild: Discord knows it (a deleted channel answers 404 and is skipped).
    const discordChannel = !row.guild_id && headers ? await getJson(`${discordApi}/channels/${row.channel_id}`, headers) : null
    const guildId = row.guild_id ?? (typeof discordChannel?.['guild_id'] === 'string' ? discordChannel['guild_id'] : null)
    if (!guildId) continue
    if (!joined.has(guildId)) {
      const guild = headers ? await getJson(`${discordApi}/guilds/${guildId}`, headers) : null
      if (!(await hubPut(bot, `/hub/mirror/guilds/${guildId}`, { name: typeof guild?.['name'] === 'string' ? guild['name'] : '' }))) continue
      joined.add(guildId)
      // Its server icon too, like Discord's.
      const icon = typeof guild?.['icon'] === 'string' ? await fetch(`https://cdn.discordapp.com/icons/${guildId}/${guild['icon']}.png?size=256`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null
      if (icon) await hubPut(bot, `/hub/mirror/guilds/${guildId}/icon`, new Uint8Array(icon))
    }
    // Imported channels exist already; others are created from Discord, category first.
    const exists = await bot.discord.channels.fetch(row.channel_id).catch(() => null)
    if (!exists && headers) {
      const channel = discordChannel ?? await getJson(`${discordApi}/channels/${row.channel_id}`, headers)
      if (!channel) continue
      const parent = typeof channel['parent_id'] === 'string' ? await getJson(`${discordApi}/channels/${channel['parent_id']}`, headers) : null
      if (parent && !(await hubPut(bot, `/hub/mirror/channels/${String(parent['id'])}`, parent))) continue
      if (!(await hubPut(bot, `/hub/mirror/channels/${row.channel_id}`, channel))) continue
    }
    const saved = await bot.db
      .insert(schema.channel_directories)
      .values({ channel_id: row.channel_id, directory: row.directory, channel_type: 'text', guild_id: guildId })
      .onConflictDoNothing()
      .catch((error: Error) => error)
    if (saved instanceof Error) logger.warn(`cannot save project channel ${row.channel_id}`, saved)
    else added++
  }
  logger.log(`project channels from the other chat: ${added} added, in ${joined.size} hub guild(s)`)
}

export type MirroredRoutine = { id: string; prompt: string; schedule: string; channel_id: string | null; thread_id: string | null; agent: string | null; model: string | null; next_run: string; status: string }

// The peer's planned routines, as `kimaki routine list` shows them; editing stays in Kimaki.
async function peerRoutines(dirs: readonly string[]): Promise<MirroredRoutine[]> {
  const routines: MirroredRoutine[] = []
  for (const dir of dirs) {
    const client = createClient({ url: `file:${path.join(dir, 'kimaki.db')}` })
    const read = await client
      .execute("SELECT id, status, schedule_kind, run_at, cron_expr, timezone, next_run_at, prompt_preview, payload_json, channel_id, thread_id FROM scheduled_tasks WHERE status IN ('planned', 'running') ORDER BY next_run_at")
      .catch((error: Error) => error)
    client.close()
    if (read instanceof Error) continue
    for (const row of read.rows) {
      const payload = (() => {
        try {
          return JSON.parse(String(row['payload_json'])) as Record<string, unknown>
        } catch {
          return {}
        }
      })()
      const model = payload['model']
      const schedule = row['schedule_kind'] === 'cron' ? `${String(row['cron_expr'])}${row['timezone'] ? ` (${String(row['timezone'])})` : ''}` : `at ${String(row['run_at'])}`
      routines.push({
        id: String(row['id']),
        prompt: String(row['prompt_preview']),
        schedule,
        channel_id: row['channel_id'] ? String(row['channel_id']) : null,
        thread_id: row['thread_id'] ? String(row['thread_id']) : typeof payload['threadId'] === 'string' ? payload['threadId'] : null,
        agent: typeof payload['agent'] === 'string' ? payload['agent'] : null,
        model: typeof model === 'string' ? model : model && typeof model === 'object' && 'id' in model ? `${String((model as Record<string, unknown>)['providerID'])}/${String((model as Record<string, unknown>)['id'])}` : null,
        next_run: String(row['next_run_at']),
        status: String(row['status']),
      })
    }
  }
  return routines
}

// Hub side: sends the peer's routines at start and whenever they change (checked every minute).
export function watchPeerRoutines(bot: Bot): () => void {
  if (!bot.hubUrl) return () => undefined
  let last = ''
  const sync = async () => {
    const routines = await peerRoutines(bot.peerDataDirs)
    const body = JSON.stringify({ routines })
    if (body === last) return
    // A failure (an older hub without the route) is retried at the next change, not every minute.
    last = body
    await hubPut(bot, '/hub/mirror/routines', { routines })
  }
  void sync()
  const timer = setInterval(() => void sync(), 60_000)
  timer.unref()
  return () => clearInterval(timer)
}

// `kimaki buttons` and `upload-to-discord` run on the Kimaki that owns the session; the peer
// shows the same on its chat. Fire and forget: the other chat must never slow or fail the call.
export function fanOutToPeers(bot: Pick<Bot, 'peerDataDirs'>, route: 'upload-request' | 'buttons' | 'upload' | 'mirror.echo' | 'mirror.channel' | 'post' | 'choice.claim' | 'copy.settings' | 'copy.pairs' | 'job.set' | 'job.done' | 'job.remove', input: Record<string, unknown>): void {
  for (const dir of bot.peerDataDirs) {
    void (async () => {
      const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
      if (!token || !port) return
      const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(60_000),
      }).catch((error: Error) => error)
      if (response instanceof Error || !response.ok) logger.warn(`${route} on the other chat failed: ${response instanceof Error ? response.message : response.status}`)
    })()
  }
}

// Asks the other chat's bot and returns its answer (the lock route's data), or null when none answered.
export async function askPeers<T>(bot: Pick<Bot, 'peerDataDirs'>, route: 'choice.claim' | 'briefing.answers', input: Record<string, unknown>, timeoutMs = 15_000): Promise<T | null> {
  for (const dir of bot.peerDataDirs) {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) continue
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error: Error) => error)
    if (response instanceof Error || !response.ok) {
      logger.warn(`${route} on the other chat failed: ${response instanceof Error ? response.message : response.status}`)
      continue
    }
    const body = await response.json().catch(() => null) as { data?: T } | null
    if (body?.data !== undefined) return body.data
  }
  return null
}

// Fork: a rename on Discord reaches the hub. The hub has no connection to Discord: it learns a
// channel's name when the hub-side bot adopts it, so a later rename never arrived.
//
//   Discord: thread, project channel or its category renamed
//     ─▶ this (Discord-side) bot ─▶ peer bot, route `mirror.channel` ─▶ PUT /hub/mirror/channels/:id
//
// Only what the hub already has: project channels, their categories and the threads in them (known=1).
export function watchRenames(bot: Bot, { sweepAfterMs = 90_000 }: { sweepAfterMs?: number } = {}): () => void {
  if (bot.hubGateway || bot.peerDataDirs.length === 0) return () => undefined
  const projectChannels = async () => new Set((await bot.db.query.channel_directories.findMany({ columns: { channel_id: true } }).catch(() => [])).map((row) => row.channel_id))
  // The name last passed on, by channel. Not the event's before and after: a rename this bot made
  // itself arrives with the new name on both sides. So a channel's first update is passed on
  // whatever changed; the PUT is the same channel again when the name did not.
  const told = new Map<string, string>()
  const changed = (id: string, name: string) => {
    if (told.get(id) === name) return false
    told.set(id, name)
    return true
  }
  const onThread = (_before: AnyThreadChannel, after: AnyThreadChannel) => {
    if (!after.parentId || !changed(after.id, after.name)) return
    void projectChannels().then((channels) => {
      // Any thread under a project channel: the hub writes only one it already has (known=1).
      if (!channels.has(after.parentId!)) return
      fanOutToPeers(bot, 'mirror.channel', { channel: threadForMirror(after) })
      logger.log(`thread ${after.id} renamed on Discord to "${after.name}": told the other chat`)
    })
  }
  const onChannel = (_before: DMChannel | NonThreadGuildBasedChannel, after: DMChannel | NonThreadGuildBasedChannel) => {
    if (!('name' in after) || !changed(after.id, after.name)) return
    void projectChannels().then(async (channels) => {
      const mirrored = channels.has(after.id) || (after.type === ChannelType.GuildCategory && [...after.children.cache.keys()].some((id) => channels.has(id)))
      if (!mirrored) return
      // The whole channel as Discord gives it, as on adoption (syncPeerChannels).
      const channel = await bot.discord.rest.get(Routes.channel(after.id)).catch(() => null)
      if (!channel) return logger.warn(`channel ${after.id} was renamed on Discord and could not be read`)
      fanOutToPeers(bot, 'mirror.channel', { channel })
      logger.log(`channel ${after.id} renamed on Discord to "${after.name}": told the other chat`)
    })
  }
  bot.discord.on(Events.ThreadUpdate, onThread)
  bot.discord.on(Events.ChannelUpdate, onChannel)
  // Renames made while this bot was down, or before it passed them on: once, a while after the start
  // (the other chat's bot may still be starting). A name the hub already has changes nothing there.
  const catchUp = setTimeout(() => void sweepThreadNames(bot, told), sweepAfterMs)
  catchUp.unref()
  return () => {
    clearTimeout(catchUp)
    bot.discord.off(Events.ThreadUpdate, onThread)
    bot.discord.off(Events.ChannelUpdate, onChannel)
  }
}

// Every open thread under a project channel, with the name Discord has for it now.
export async function sweepThreadNames(bot: Bot, told = new Map<string, string>()): Promise<number> {
  const channels = new Set((await bot.db.query.channel_directories.findMany({ columns: { channel_id: true } }).catch(() => [])).map((row) => row.channel_id))
  let sent = 0
  for (const channel of bot.discord.channels.cache.values()) {
    // Every open thread under a project channel: the hub writes only one it already has (known=1).
    if (!channel.isThread() || !channel.parentId || !channels.has(channel.parentId) || channel.archived) continue
    told.set(channel.id, channel.name)
    fanOutToPeers(bot, 'mirror.channel', { channel: threadForMirror(channel) })
    sent++
    // Not all at once: the other bot passes each one on to the hub.
    await new Promise((settle) => setTimeout(settle, 40))
  }
  if (sent > 0) logger.log(`thread names: ${sent} open thread(s) passed to the other chat`)
  return sent
}

// A thread as Discord's API gives it, from what the gateway keeps: the hub replaces what a copy
// leaves out on a hub from before 5 Dec 2026 (archived and locked back to false, its starter
// forgotten), so a rename carries the thread's state and owner too.
export function threadForMirror(thread: AnyThreadChannel): Record<string, unknown> {
  const archivedAt = thread.archiveTimestamp ?? thread.createdTimestamp ?? Date.now()
  return {
    id: thread.id,
    guild_id: thread.guildId,
    type: thread.type,
    name: thread.name,
    parent_id: thread.parentId,
    owner_id: thread.ownerId,
    thread_metadata: {
      archived: thread.archived === true,
      auto_archive_duration: thread.autoArchiveDuration ?? 1440,
      archive_timestamp: new Date(archivedAt).toISOString(),
      locked: thread.locked === true,
      ...(thread.invitable !== null && { invitable: thread.invitable }),
      ...(thread.createdTimestamp && { create_timestamp: new Date(thread.createdTimestamp).toISOString() }),
    },
    ...(thread.lastMessageId && { last_message_id: thread.lastMessageId }),
    ...(thread.messageCount !== null && { message_count: thread.messageCount }),
    ...(thread.memberCount !== null && { member_count: thread.memberCount }),
    ...(thread.totalMessageSent !== null && { total_message_sent: thread.totalMessageSent }),
    ...(thread.rateLimitPerUser !== null && { rate_limit_per_user: thread.rateLimitPerUser }),
    flags: thread.flags.bitfield,
  }
}

// The hub-side bot's part: the channel as the other chat's bot saw it goes to the hub's mirror.
export async function mirrorChannel(bot: Pick<Bot, 'hubUrl' | 'token' | 'outbox'>, channel: Record<string, unknown>): Promise<{ mirrored: boolean }> {
  const id = channel['id']
  if (!bot.hubUrl || typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return { mirrored: false }
  // `known=1`: only a channel the hub already has is written (404 otherwise, nothing made). A hub
  // from before 5 Dec 2026 ignores it and would create the thread.
  const route = `/hub/mirror/channels/${id}?known=1`
  const response = await (bot.outbox?.put(route, 'PUT', JSON.stringify(channel)) ??
    hubJson(bot.token, `${bot.hubUrl}${route}`, channel, 'PUT', 30_000)).catch((error: Error) => error)
  if (response instanceof Error || (!response.ok && response.status !== 404)) logger.warn(`hub mirror of channel ${id} failed: ${response instanceof Error ? response.message : response.status}`)
  return { mirrored: !(response instanceof Error) && response.ok }
}

// Like fanOutToPeers, for a caller that waits: true when a peer bot took it.
export async function sendToPeers(bot: Pick<Bot, 'peerDataDirs'>, route: 'upload', input: Record<string, unknown>, timeoutMs = 120_000): Promise<boolean> {
  const results = await Promise.all(bot.peerDataDirs.map(async (dir) => {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) return false
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error: Error) => error)
    if (response instanceof Error || !response.ok) logger.warn(`${route} on the other chat failed: ${response instanceof Error ? response.message : response.status}`)
    return !(response instanceof Error) && response.ok
  }))
  return results.includes(true)
}

// A prompt typed on the other chat was edited (text) or deleted (null): its copy here follows.
// Discord side: the echo line. Hub side: the person's message the hub mirror holds.
export async function followPeerPrompt(bot: HubMirror & { effects: Pick<Bot['effects'], 'editEcho'> }, { messageId, text }: { messageId: string; text: string | null }): Promise<{ followed: boolean }> {
  if (!bot.hubUrl) return { followed: await bot.effects.editEcho(messageId, text) }
  const mirrored = mirroredPrompts.get(messageId)
  if (!mirrored) return { followed: false }
  if (text === null) {
    mirroredPrompts.delete(messageId)
    await mirrored.written
    if (bot.outbox) return {followed:(await bot.outbox.put(`/hub/mirror/messages/${messageId}`, 'DELETE')).ok}
    const response = await hubRequest(bot.token, `${bot.hubUrl}/hub/mirror/messages/${messageId}`, { method: 'DELETE' }, 30_000).catch(() => null)
    return { followed: Boolean(response?.ok) }
  }
  const { threadId, prompt } = mirrored
  if (prompt.voiceNote && !text.trim()) return { followed: await mirrored.written }
  const updated = { ...prompt, text, ...(prompt.voiceNote && { voiceNote: { ...prompt.voiceNote, transcript: text } }) }
  const edited = new Date().toISOString()
  const written = mirrored.written.then(() => putPrompt(bot, threadId, updated, edited))
  mirroredPrompts.set(messageId, { threadId, prompt: updated, edited, written })
  return { followed: await written }
}

// Hub side: the bot's custom status says whether this machine's agents are working, as the
// hub shows it under the bot. One status per bot, so a count, not one thread's step.
export function watchHubStatus(bot: Pick<Bot, 'hubUrl' | 'discord' | 'store'>): () => void {
  if (!bot.hubUrl) return () => undefined
  let shown = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  const update = (readyShard?: number) => {
    if (!bot.discord.user) return
    const busy = Object.values(bot.store.getState().threads).filter(isBusy).length
    const state = busy === 0 ? 'Idle' : `Working in ${busy} thread${busy === 1 ? '' : 's'}`
    // A fresh READY has no previous presence. Replay an unchanged count to that shard;
    // a changed count still goes to every shard, even if READY beats the store timer.
    if (state === shown && readyShard === undefined) return
    bot.discord.user.setPresence({
      ...(state === shown && { shardId: readyShard }),
      activities: [{ type: ActivityType.Custom, name: 'Custom Status', state }],
    })
    shown = state
  }
  bot.discord.on(Events.ShardReady, update)
  update()
  const off = bot.store.subscribe(() => {
    timer ??= setTimeout(() => {
      timer = null
      update()
    }, 2_000)
  })
  return () => {
    off()
    bot.discord.off(Events.ShardReady, update)
    if (timer) clearTimeout(timer)
  }
}
