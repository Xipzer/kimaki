// Fork: Workspace items (Vocorum docs/workspace-items.md): what an agent puts beside its thread for
// the person to open: a page it wrote (`html`) or a document (`doc`). Many items per thread, each
// with a stable id; a new file under the same id is its next version.
//
//   kimaki_workspace / `kimaki workspace put|show|close`
//     ─▶ lock route `workspace` of the bot that owns the session
//     ─▶ the file is checked here first: a regular file inside the session's folder or the temp
//        folder, and no secret in its text (the hub's own rule, so no chat ever gets a refused file)
//     ─▶ this bot is on a hub ─ yes ─▶ PUT /hub/workspace/:thread/items/:id   (DELETE to close)
//                             └ no ──▶ the same call on each peer bot that is (route `workspace.copy`)
//     ─▶ a bot on Discord shows the item as one message with the file attached, edited in place
//        for each version and deleted on close (Discord has no Workspace)
//
// A file whose bytes did not change is not sent again, so a page that is saved often adds no versions.
// `bind` keeps an item in step with its file: the bot that owns the session watches the file and
// publishes it again a while after a save (put with bind:false, or close, stops that).

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DiscordAPIError, GuildPremiumTier, MessageFlags, RESTJSONErrorCodes, type ButtonInteraction } from 'discord.js'
import { z } from 'zod'

import { oc, readMarker, type Bot } from './bot.ts'
import { maskSecrets } from './board-mask.ts'
import { copyAllowed } from './discord-copy.ts'
import { ConfigError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'
import { briefingFiles, briefingMessage, briefingTurn, claimBriefing, forgetBriefing, postedBriefing, readBriefing } from './workspace-briefing.ts'
import { resumeAnswers } from './briefing-outbox.ts'

const logger = createLogger('WORKSPACE')

const sessionId = z.string().min(1).max(160)
export const itemInput = z
  .object({
    op: z.enum(['put', 'show', 'close', 'site']),
    id: z.string().regex(/^[a-z0-9-]{1,32}$/, 'An item id is 1 to 32 of a-z, 0-9 and -'),
    sessionId: sessionId.optional(),
    threadId: z.string().regex(/^\d{1,20}$/).optional(),
    callerSessionId: sessionId.optional(),
    kind: z.enum(['html', 'doc', 'briefing']).optional(),
    title: z.string().min(1).optional(),
    file: z.string().min(1).optional(),
    show: z.boolean().optional(),
    bind: z.boolean().optional(),
    // op site: a web app running on this machine, shown live (Vocorum docs/workspace-items.md "Sites").
    port: z.number().int().min(1).max(65535).optional(),
    path: z.string().regex(/^\/[^\s]{0,2000}$/, 'A path starts with /').optional(),
    // From the owning bot to its peer: the version the hub gave, for the other chat's copy.
    v: z.number().int().positive().optional(),
  })
  .strict()
  .refine((x) => !!x.sessionId !== !!x.threadId, 'Specify just one root session or thread.')
  .refine((x) => x.op !== 'put' || x.file !== undefined, 'Give the file to publish.')
  .refine((x) => x.op !== 'site' || x.port !== undefined, 'Give the port the site listens on.')
  .refine((x) => x.op === 'site' || (x.port === undefined && x.path === undefined), 'port and path go with site.')
  .refine((x) => x.bind === undefined || x.op === 'put', 'bind goes with put.')
export type ItemInput = z.infer<typeof itemInput>
export type ItemReceipt = { id: string; v?: number; closed?: boolean; unchanged?: boolean; shown?: boolean; bound?: boolean; url?: string; site?: unknown }

// By extension: what the hub takes for each kind (its DOC_TYPES, and text/html for a page).
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html',
  '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
}
// Text is read for pasted secrets, as the hub does.
const TEXT = /^(text\/|application\/json$)/
const SCAN_PIECE = 4 * 1024 * 1024
const SCAN_OVERLAP = 4096

const refuse = (reason: string) => new ConfigError({ reason })
// What a Briefing put says where the hub cannot draw it: the briefing skill then asks in the chat.
export const NO_BRIEFING_HUB = 'This Vocorum hub has no Briefing yet: ask in the chat (see the briefing skill).'

// A .json item that is a Briefing (or was said to be one), read for the hub (`inline` pictures) or for Discord's
// copy (`count`): null when it is a plain document. A picture it names is an image file in the session or temp
// folder, or anywhere in the home folder (the skill names them there, often by "~/..."); never a hidden one.
function questionnaire(t: { directory: string }, input: ItemInput, file: { absolute: string; type: string }, pictures: 'inline' | 'count') {
  if (input.kind === 'doc') return Promise.resolve(null)
  if (file.type !== 'application/json') return Promise.resolve(input.kind === 'briefing' ? refuse('A Briefing is a .json file.') : null)
  const resolve = async (name: string) => {
    const expanded = name === '~' || name.startsWith('~/') ? path.join(os.homedir(), name.slice(1)) : name
    if (!/\.(png|jpe?g|gif|webp)$/i.test(expanded)) return refuse('a picture is a PNG, JPEG, GIF or WebP file.')
    const here = await resolveItemFile({ directory: t.directory, file: expanded })
    return here instanceof Error ? resolveItemFile({ directory: os.homedir(), file: expanded }).then((home) => (home instanceof Error ? here : home)) : here
  }
  return readBriefing({ absolute: file.absolute, said: input.kind === 'briefing', pictures, resolve })
}

// The file an agent named: a regular file whose real place is inside the session's folder or the
// temp folder (so a link cannot lead out of them), with no hidden part in its path (those hold
// credentials more often than pages).
export async function resolveItemFile({ directory, file }: { directory: string; file: string }): Promise<ConfigError | { absolute: string; type: string; size: number }> {
  const type = TYPES[path.extname(file).toLowerCase()]
  if (!type) return refuse(`A Workspace item is one of: ${Object.keys(TYPES).join(' ')}`)
  const failed = () => refuse('Cannot publish this file. Use a regular file inside the session folder or the temp folder, with no hidden folder in its path.')
  try {
    const absolute = await fs.promises.realpath(path.resolve(directory, file))
    const roots = await Promise.all([directory, os.tmpdir()].map((root) => fs.promises.realpath(root).catch(() => null)))
    const root = roots.find((candidate) => candidate && candidate !== path.parse(candidate).root && absolute.startsWith(candidate + path.sep))
    if (!root || path.relative(root, absolute).split(path.sep).some((part) => part.startsWith('.'))) return failed()
    const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) return failed()
      if (stat.size === 0) return refuse('The file is empty.')
      return { absolute, type, size: stat.size }
    } finally {
      await handle.close()
    }
  } catch {
    return failed()
  }
}

// The digest of the file, and whether its text holds what looks like a secret. Read in pieces
// that overlap, so a secret across a boundary is still seen whole.
// Embedded pictures (data: URLs) are not text: a megabyte of base64 holds a key-like run by chance, and a page
// with pictures was refused at random. Their runs are left out of the scan, also one cut by a piece boundary.
const DATA_URL = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g
const BASE64_RUN_START = /^[A-Za-z0-9+/=]+/
const BASE64_RUN = /[A-Za-z0-9+/]{1024,}={0,2}/g
// `continued`: the piece before ended inside a picture whose start is not in this piece, so this one starts inside
// it. `open`: this piece ends inside one, and how far back it started.
export function scannable(text: string, continued = false): { text: string; open: number | null } {
  let open: number | null = null
  const out = text.replace(DATA_URL, (run, at: number) => {
    if (at + run.length === text.length) open = text.length - at
    return 'data:'
  })
  // As the hub judges: any unbroken base64 run of 1 KB or more with a + or / in it is data too. Base64url (web
  // tokens) has neither, so it is still read.
  const bare = out.replace(BASE64_RUN, (run) => (/[+/]/.test(run) ? '' : run))
  return { text: continued ? bare.replace(BASE64_RUN_START, '') : bare, open }
}

export async function inspectFile({ absolute, text }: { absolute: string; text: boolean }): Promise<{ digest: string; secret: boolean }> {
  const hash = crypto.createHash('sha256')
  const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const piece = Buffer.alloc(SCAN_PIECE)
    let position = 0
    let hashed = 0
    let secret = false
    let inside = false
    for (;;) {
      const { bytesRead } = await handle.read(piece, 0, piece.length, position)
      if (bytesRead === 0) break
      // Bytes of the overlap were hashed with the piece before.
      hash.update(piece.subarray(hashed - position, bytesRead))
      hashed = position + bytesRead
      if (text && !secret) {
        const part = scannable(piece.subarray(0, bytesRead).toString('utf8'), inside)
        secret = maskSecrets(part.text) !== part.text
        // The next piece starts SCAN_OVERLAP bytes back: inside this picture only if it began before that.
        inside = part.open !== null && part.open > SCAN_OVERLAP
      }
      if (bytesRead < piece.length) break
      position += bytesRead - SCAN_OVERLAP
    }
    return { digest: hash.digest('hex'), secret }
  } finally {
    await handle.close()
  }
}

type Target = { threadId: string; session: string; directory: string }

// Sites this bot published, `<thread>/<item>` -> the port on this machine: the only ports the relay
// ever connects to. In the data folder, so a restart keeps them.
const sitesFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-sites.json')
export function publishedSites(bot: Pick<Bot, 'dataDir'>): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(sitesFile(bot), 'utf8'))
    return Object.fromEntries(Object.entries(saved && typeof saved === 'object' ? saved : {}).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] > 0 && entry[1] < 65536))
  } catch {
    return {}
  }
}
function keepSite(bot: Pick<Bot, 'dataDir'>, key: string, port: number | null) {
  const sites = publishedSites(bot)
  if (port === null ? !(key in sites) : sites[key] === port) return
  if (port === null) delete sites[key]
  else sites[key] = port
  const temp = `${sitesFile(bot)}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(sites), { mode: 0o600 })
  fs.renameSync(temp, sitesFile(bot))
}
// Never a site: OpenCode's port and the lock ports of this bot and its peers.
export async function reservedPorts(bot: Pick<Bot, 'dataDir' | 'peerDataDirs' | 'opencode'>): Promise<Set<number>> {
  const ports = new Set<number>()
  const opencode = bot.opencode.endpoint?.url
  if (opencode) ports.add(Number(new URL(opencode).port))
  for (const dir of [bot.dataDir, ...bot.peerDataDirs]) {
    const port = Number((await fs.promises.readFile(path.join(dir, 'lock-port'), 'utf8').catch(() => '')).trim())
    if (Number.isInteger(port) && port > 0) ports.add(port)
  }
  return ports
}

// The other chat's copy is waited for this long; it goes on after that.
const COPY_PATIENCE_MS = 20_000
const within = <T>(ms: number, work: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([work, new Promise<null>((settle) => { timer = setTimeout(() => settle(null), ms); timer.unref() })]).finally(() => clearTimeout(timer))
}
const gone = (error: unknown) => error instanceof DiscordAPIError && (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel)
// What Discord takes as one file, by the server's boost level.
const DISCORD_FILE_MIB: Partial<Record<GuildPremiumTier, number>> = { [GuildPremiumTier.Tier2]: 50, [GuildPremiumTier.Tier3]: 100 }

// The root session thread the item belongs to. `replica`: this bot shows a session another bot of
// this machine owns (the other chat of a mirrored session).
async function target(bot: Bot, input: Pick<ItemInput, 'sessionId' | 'threadId' | 'callerSessionId'>, replica: boolean): Promise<Target | Error> {
  const { roots, sessionThreads } = bot.store.getState()
  const threadId = input.threadId ?? sessionThreads[input.sessionId ?? '']
  const session = threadId && roots[threadId]
  if (!session || !threadId || (input.sessionId && input.sessionId !== session) || (input.callerSessionId && input.callerSessionId !== session)) {
    return refuse('A Workspace item belongs to the root session of its own thread.')
  }
  const info = await oc(bot, 'session.get', (client) => client.session.get({ sessionID: session }))
  if (info instanceof Error) return info
  const marker = readMarker(info.metadata)
  if (info.parentID || !marker?.dataDir || !path.isAbsolute(marker.dataDir)) return refuse('No owning Kimaki session thread for this item.')
  const owner = path.resolve(marker.dataDir)
  const mine = owner === path.resolve(bot.dataDir)
  if (replica ? mine || !bot.peerDataDirs.includes(owner) : !mine) return refuse('Use the Kimaki that owns this session to publish its Workspace items.')
  return { threadId, session, directory: info.location.directory }
}

async function peerCall(dir: string, body: Record<string, unknown>, route = 'workspace.copy'): Promise<{ ok: boolean; data: unknown } | null> {
  try {
    const read = (name: string) => fs.promises.readFile(path.join(dir, name), 'utf8')
    const [token, port] = await Promise.all([read('lock-token'), read('lock-port')])
    if (!/^\d{1,5}$/.test(port.trim())) return null
    const response = await fetch(`http://127.0.0.1:${Number(port)}/kimaki/${route}`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
    })
    return { ok: response.ok, data: await response.json().catch(() => null) }
  } catch {
    return null
  }
}

// A page asked its agent for something: the person pressed a button the page drew. The hub clicks
// `ws:<item>:<v>:<action id>` on a message of this bot; what was asked is read from the hub and
// handed to the session as a turn of that person, shown as one line on every chat of the session.
export const ITEM_ACTION_PREFIX = 'ws:'

async function press(bot: Bot, interaction: ButtonInteraction) {
  const [item = '', version = '', action = ''] = interaction.customId.slice(ITEM_ACTION_PREFIX.length).split(':')
  // Not a thread this bot serves, or not on a hub: leave the press alone.
  if (!bot.hubGateway || !bot.store.getState().roots[interaction.channelId] || !/^[A-Za-z0-9_-]{1,64}$/.test(action)) return
  const response = await fetch(`${bot.hubGateway}/hub/workspace/${interaction.channelId}/actions/${action}`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null)
  const asked: unknown = response?.ok ? await response.json().catch(() => null) : null
  const fields = asked && typeof asked === 'object' && !Array.isArray(asked) ? (asked as Record<string, unknown>) : null
  const name = fields && typeof fields['name'] === 'string' ? fields['name'] : null
  // Unanswered: the hub tells the page the action was not taken, so nothing half-happens.
  if (!fields || !name || fields['item'] !== item || String(fields['v']) !== version) return logger.warn(`action ${action} of item ${item} in thread ${interaction.channelId} could not be read`)
  await interaction.deferUpdate().catch(() => undefined)
  const user = fields['user'] && typeof fields['user'] === 'object' ? (fields['user'] as Record<string, unknown>) : {}
  const data = fields['data'] === null || fields['data'] === undefined ? '' : ` ${JSON.stringify(fields['data'])}`
  // A Briefing's Send (workspace-briefing.ts): the person's lines, then the answers as the skill's pages give them.
  const answers = name === 'briefing' ? briefingTurn(item, fields['data']) : null
  if (answers) {
    const briefing=(fields['data'] as {briefing?:unknown}).briefing
    if(typeof briefing!=='string') return
    const claimed=await claimBriefing(bot,bot.store.getState().roots[interaction.channelId]!,item,Number(version),briefing)
    if(!claimed.chosen) return
  }
  const result = await send(
    bot,
    { threadId: interaction.channelId, prompt: answers ?? `Workspace ${item}: ${name}${data}`, ...(typeof user['id'] === 'string' && { user: [user['id']] }) },
    { localOnly: true, ...(typeof user['name'] === 'string' && user['name'] && { username: user['name'] }) },
  )
  if (result instanceof Error) logger.warn(`action ${name} of item ${item} in thread ${interaction.channelId}`, result)
  else logger.log(`item ${item} v${version} of thread ${interaction.channelId}: ${name} by ${typeof user['name'] === 'string' ? user['name'] : 'someone'}`)
}

export const itemActionRoutes: InteractionRoutes = { buttons: { [ITEM_ACTION_PREFIX]: press } }

export function createWorkspaceItems({ delayMs = 10_000, retryMs = 60_000 }: { delayMs?: number; retryMs?: number } = {}) {
  // The bytes last sent per item, so an unchanged file adds no version. Kept in the bot's data
  // folder (digests only, never the file), so a restart does not make the next save a new version.
  // An item not sent for 90 days is forgotten: its next put is sent again.
  type Sent = { digest: string; v: number; title: string | null; at: number }
  let sent: Map<string, Sent> | null = null
  const sentFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-sent.json')
  const remembered = (bot: Pick<Bot, 'dataDir'>): Map<string, Sent> => {
    if (sent) return sent
    sent = new Map()
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(sentFile(bot), 'utf8'))
      const oldest = Date.now() - 90 * 86_400_000
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { digest, v, title, at } = (entry ?? {}) as Partial<Sent>
        if (typeof digest === 'string' && typeof v === 'number' && typeof at === 'number' && at > oldest) sent.set(key, { digest, v, title: typeof title === 'string' ? title : null, at })
      }
    } catch {
      // No file yet, or one cut short: start empty.
    }
    return sent
  }
  const remember = (bot: Pick<Bot, 'dataDir'>, key: string, entry: Sent | null) => {
    const all = remembered(bot)
    if (entry) all.set(key, entry)
    else if (!all.delete(key)) return
    try {
      const temp = `${sentFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 })
      fs.renameSync(temp, sentFile(bot))
    } catch (error) {
      logger.warn('could not keep what was sent', error)
    }
  }

  async function hub(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const url = `${bot.hubGateway}/hub/workspace/${t.threadId}/items/${input.id}`
    const key = `${t.threadId}/${input.id}`
    const answer = async (response: Response | Error): Promise<Error | Record<string, unknown>> => {
      if (response instanceof Error) return refuse(`The hub did not answer: ${response.message}`)
      const body: unknown = await response.json().catch(() => null)
      const fields = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
      const said = typeof fields['message'] === 'string' ? fields['message'] : typeof fields['error'] === 'string' ? fields['error'] : null
      // A hub from before Workspace items has no such route.
      if (response.status === 404 && (!said || /^not found$/i.test(said))) return refuse('This Vocorum hub does not take Workspace items yet: it needs an update. Put the result in the chat or attach the file instead.')
      if (!response.ok) return refuse(said ?? `The hub refused the item (${response.status}).`)
      return fields
    }
    if (input.op === 'site') {
      const port = input.port!
      const reserved = await reservedPorts(bot)
      if (reserved.has(port)) return refuse(`Port ${port} is Kimaki's or OpenCode's own, not a site.`)
      if (input.title && maskSecrets(input.title) !== input.title) return refuse('The title holds what looks like a secret. Change it and publish again.')
      const published = await answer(
        await fetch(url, {
          method: 'PUT',
          headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json', 'x-ws-kind': 'site', ...(input.show && { 'x-ws-show': '1' }) },
          body: JSON.stringify({ port, ...(input.path && { path: input.path }), ...(input.title && { title: input.title }) }),
          signal: AbortSignal.timeout(30_000),
        }).catch((error: Error) => error),
      )
      if (published instanceof Error) return published
      // Only a port published here is ever relayed to (workspace-relay.ts).
      keepSite(bot, key, port)
      const v = typeof published['v'] === 'number' ? published['v'] : 0
      logger.log(`published site ${input.id} (port ${port}) to thread ${t.threadId}`)
      return { id: input.id, v, ...(input.show && { shown: true }), ...(typeof published['url'] === 'string' && { url: published['url'] }), ...(published['site'] !== undefined && { site: published['site'] }) }
    }
    if (input.op === 'close') {
      const closed = await answer(await fetch(url, { method: 'DELETE', headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error))
      if (closed instanceof Error) return closed
      remember(bot, key, null)
      keepSite(bot, key, null)
      logger.log(`closed item ${input.id} of thread ${t.threadId}`)
      return { id: input.id, closed: true }
    }
    // Asking him to look at what is already there: no new version.
    const look = async (): Promise<Error | ItemReceipt> => {
      const response = await fetch(`${url}/show`, { method: 'POST', headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error)
      // The hub does not have it (any more): what was remembered of it is wrong.
      if (!(response instanceof Error) && response.status === 404) remember(bot, key, null)
      const shown = await answer(response)
      if (shown instanceof Error) return shown
      logger.log(`asked the reader to look at item ${input.id} of thread ${t.threadId}`)
      return { id: input.id, ...(typeof shown['v'] === 'number' && { v: shown['v'] }), shown: true }
    }
    if (input.file === undefined) return look()
    const file = await resolveItemFile({ directory: t.directory, file: input.file })
    if (file instanceof Error) return file
    const form = await questionnaire(t, input, file, 'inline')
    if (form instanceof Error) return form
    const kind = form ? 'briefing' : file.type === 'text/html' ? 'html' : 'doc'
    if (input.kind && input.kind !== kind) return refuse(kind === 'html' ? 'An .html file is a page: publish it as kind html.' : 'Kind html needs one self-contained .html file.')
    if (input.title && maskSecrets(input.title) !== input.title) return refuse('The title holds what looks like a secret. Change it and publish again.')
    const inspected = await inspectFile({ absolute: file.absolute, text: TEXT.test(file.type) })
    // Refused whole, never masked: a page must not silently differ from what was written.
    if (inspected.secret) return refuse('The file holds what looks like a secret (a key, token or password). Remove it and publish again.')
    // A Briefing is sent as read, pictures and all: a changed picture is a new version too.
    const body = form ? JSON.stringify(form) : null
    const digest = body ? crypto.createHash('sha256').update(body).digest('hex') : inspected.digest
    const before = remembered(bot).get(key)
    const show = input.show === true || input.op === 'show'
    if (before && before.digest === digest && (input.title ?? before.title) === before.title) {
      if (!show) return { id: input.id, v: before.v, unchanged: true }
      const looked = await look()
      // A hub from before the show route: the file is sent again with the request to look.
      if (!(looked instanceof Error)) return { ...looked, unchanged: true }
    }
    const put = async (as: string, type: string, sent: string | Blob) =>
      fetch(url, {
        method: 'PUT',
        headers: {
          authorization: `Bot ${bot.token}`,
          'content-type': type,
          'x-ws-kind': as,
          ...(input.title && { 'x-ws-title': encodeURIComponent(input.title) }),
          ...(show && { 'x-ws-show': '1' }),
        },
        body: sent,
        signal: AbortSignal.timeout(10 * 60_000),
      }).catch((error: Error) => error)
    // Read from disk as it is sent: an item has no size limit.
    let response = await put(kind, body ? 'application/json' : file.type, body ?? (await fs.openAsBlob(file.absolute)))
    // A hub from before Briefings takes no such kind. No page instead: an older hub has no kit v2 to draw one,
    // so the agent asks in the chat (the briefing skill says how).
    if (form && !(response instanceof Error) && response.status === 400) {
      const said: unknown = await response.clone().json().catch(() => null)
      const words = said && typeof said === 'object' ? String((said as Record<string, unknown>)['error'] ?? (said as Record<string, unknown>)['message'] ?? '') : ''
      if (/x-ws-kind/i.test(words)) return refuse(NO_BRIEFING_HUB)
    }
    const published = await answer(response)
    if (published instanceof Error) return published
    const v = typeof published['v'] === 'number' ? published['v'] : 0
    remember(bot, key, { digest, v, title: input.title ?? before?.title ?? null, at: Date.now() })
    logger.log(`published item ${input.id} v${v} (${kind}, ${body?.length ?? file.size} bytes) to thread ${t.threadId}`)
    return { id: input.id, v, ...(show && { shown: true }), ...(typeof published['url'] === 'string' && { url: published['url'] }) }
  }

  // Discord's copy of an item: one message of this bot with the file attached, edited in place
  // for each version. What was posted is kept in the data folder, like what was sent to the hub.
  type Posted = { message: string; digest: string; v: number; title: string | null }
  let posted: Map<string, Posted> | null = null
  const postedFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-posted.json')
  const postedItems = (bot: Pick<Bot, 'dataDir'>): Map<string, Posted> => {
    if (posted) return posted
    posted = new Map()
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(postedFile(bot), 'utf8'))
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { message, digest, v, title } = (entry ?? {}) as Partial<Posted>
        if (typeof message === 'string' && /^\d{1,20}$/.test(message) && typeof digest === 'string' && typeof v === 'number') posted.set(key, { message, digest, v, title: typeof title === 'string' ? title : null })
      }
    } catch {
      // Nothing posted yet.
    }
    return posted
  }
  const keepPosted = (bot: Pick<Bot, 'dataDir'>) => {
    try {
      const temp = `${postedFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(postedItems(bot))), { mode: 0o600 })
      fs.renameSync(temp, postedFile(bot))
    } catch (error) {
      logger.warn('could not keep what was posted', error)
    }
  }
  async function post(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const key = `${t.threadId}/${input.id}`
    const all = postedItems(bot)
    const before = all.get(key)
    // Where the hub's owner turned the Discord copy off, nothing new goes there (discord-copy.ts); a close still clears.
    if (input.op !== 'close' && !copyAllowed(bot, t.threadId)) return { id: input.id, ...((input.v ?? before?.v) && { v: input.v ?? before?.v }) }
    try {
      const thread = await bot.discord.channels.fetch(t.threadId)
      if (!thread?.isThread()) return refuse('This session has no thread on Discord.')
      if (input.op === 'close') {
        if (before) await thread.messages.delete(before.message).catch((error: unknown) => (gone(error) ? null : Promise.reject(error)))
        if (all.delete(key)) keepPosted(bot)
        forgetBriefing(bot.dataDir, key)
        return { id: input.id, closed: true }
      }
      if (input.op === 'site') {
        // Discord cannot show it: one line saying where it is, edited in place like a file.
        const title = input.title ?? before?.title ?? null
        const digest = `site:${input.port}${input.path ?? '/'}`
        if (before && before.digest === digest && before.title === title) return { id: input.id, v: before.v, unchanged: true }
        const v = input.v ?? (before?.v ?? 0) + 1
        const body = { content: `Workspace · ${title ?? input.id} · live site (port ${input.port}${input.path && input.path !== '/' ? `, ${input.path}` : ''}): open it in Vocorum's Workspace`.slice(0, 2000), allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds as const }
        const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
        const message = edited ?? (await thread.send(body))
        all.set(key, { message: message.id, digest, v, title })
        keepPosted(bot)
        return { id: input.id, v }
      }
      // Asking him to look is the hub's: Discord has the message already.
      if (input.file === undefined) return { id: input.id, ...(before && { v: before.v }) }
      const file = await resolveItemFile({ directory: t.directory, file: input.file })
      if (file instanceof Error) return file
      const title = input.title ?? before?.title ?? null
      if (title && maskSecrets(title) !== title) return refuse('The title holds what looks like a secret. Change it and publish again.')
      const { digest, secret } = await inspectFile({ absolute: file.absolute, text: TEXT.test(file.type) })
      if (secret) return refuse('The file holds what looks like a secret (a key, token or password). Remove it and publish again.')
      if (before && before.digest === digest && before.title === title) return { id: input.id, v: before.v, unchanged: true }
      const v = input.v ?? (before?.v ?? 0) + 1
      // A Briefing: its text, with selects or a stepper to answer it here.
      const form = await questionnaire(t, input, file, 'inline')
      if (form instanceof Error) return form
      if (form) {
        const pictures = briefingFiles(form, (DISCORD_FILE_MIB[thread.guild.premiumTier] ?? 10) * 1024 * 1024)
        const body = {
          ...briefingMessage({ item: input.id, title: title ?? form.title, v, form, attached: { files: pictures.files.length, left: pictures.left } }),
          files: pictures.files, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds as const,
        }
        const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
        const message = edited ?? (await thread.send(body))
        all.set(key, { message: message.id, digest, v, title })
        keepPosted(bot)
        postedBriefing(bot.dataDir, key, { form, v, message: message.id })
        logger.log(`posted Briefing ${input.id} v${v} in Discord thread ${t.threadId}`)
        return { id: input.id, v }
      }
      forgetBriefing(bot.dataDir, key)
      const fits = file.size <= (DISCORD_FILE_MIB[thread.guild.premiumTier] ?? 10) * 1024 * 1024
      const body = {
        content: `Workspace · ${title ?? input.id} · v${v}${fits ? '' : ` · too large for Discord (${Math.ceil(file.size / 1024 / 1024)} MB), open it on Vocorum`}`.slice(0, 2000),
        allowedMentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds as const,
        files: fits ? [{ attachment: file.absolute, name: `${input.id}${path.extname(file.absolute).toLowerCase()}` }] : [],
      }
      // A message he deleted is posted anew.
      const edited = before ? await thread.messages.edit(before.message, { ...body, attachments: [] }).catch((error: unknown) => (gone(error) ? null : Promise.reject(error))) : null
      const message = edited ?? (await thread.send(body))
      all.set(key, { message: message.id, digest, v, title })
      keepPosted(bot)
      logger.log(`posted item ${input.id} v${v} in Discord thread ${t.threadId}`)
      return { id: input.id, v }
    } catch (error) {
      return refuse(`Discord did not take the item: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`)
    }
  }

  // Items bound to their file, by `<thread>/<item>`: kept in the data folder of the bot that owns
  // the session, so a restart goes on watching.
  type Bound = { session: string; directory: string; file: string }
  type Watch = Bound & { watcher?: fs.FSWatcher; timer?: ReturnType<typeof setTimeout>; retry?: ReturnType<typeof setTimeout>; running?: boolean; again?: boolean; failures: number }
  const bound = new Map<string, Watch>()
  let closed = false
  const boundFile = (bot: Pick<Bot, 'dataDir'>) => path.join(bot.dataDir, 'workspace-bound.json')
  const keepBound = (bot: Pick<Bot, 'dataDir'>) => {
    try {
      const temp = `${boundFile(bot)}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries([...bound].map(([key, { session, directory, file }]) => [key, { session, directory, file }]))), { mode: 0o600 })
      fs.renameSync(temp, boundFile(bot))
    } catch (error) {
      logger.warn('could not keep which items are bound', error)
    }
  }
  const disarm = (key: string) => {
    const watch = bound.get(key)
    if (!watch) return false
    watch.watcher?.close()
    clearTimeout(watch.timer)
    clearTimeout(watch.retry)
    return bound.delete(key)
  }
  function republish(bot: Bot, key: string, watch: Watch) {
    // Saves within the delay are one publish; a save during a publish is one more after it.
    if (watch.timer || closed) return
    watch.timer = setTimeout(() => {
      watch.timer = undefined
      if (bound.get(key) !== watch) return
      if (watch.running) return void (watch.again = true)
      watch.running = true
      const [threadId = '', id = ''] = key.split('/')
      void (async () => {
        // The thread has another session now: this binding is over.
        const root = bot.store.getState().roots[threadId]
        if (root && root !== watch.session) {
          if (disarm(key)) keepBound(bot)
          return
        }
        const result = await deliver(bot, { op: 'put', id, threadId, file: watch.file }).catch((error: Error) => error)
        clearTimeout(watch.retry)
        if (!(result instanceof Error)) return void (watch.failures = 0)
        // A save that cannot be published (a secret in it, the file gone, the hub away) leaves the
        // last version. Tried again a few times, further apart, in case the hub was only away; the next save tries anyway.
        if (watch.failures === 0) logger.warn(`bound item ${id} of thread ${threadId} was not published: ${result.message.slice(0, 200)}`)
        if (++watch.failures > 5 || bound.get(key) !== watch || closed) return
        watch.retry = setTimeout(() => republish(bot, key, watch), retryMs * watch.failures)
        watch.retry.unref()
      })().finally(() => {
        watch.running = false
        if (watch.again) {
          watch.again = false
          republish(bot, key, watch)
        }
      })
    }, delayMs)
    watch.timer.unref()
  }
  function arm(bot: Bot, key: string, entry: Bound) {
    const before = bound.get(key)
    if (before && before.session === entry.session && before.directory === entry.directory && before.file === entry.file) return
    disarm(key)
    if (closed) return
    const watch: Watch = { ...entry, failures: 0 }
    bound.set(key, watch)
    const absolute = path.resolve(entry.directory, entry.file)
    try {
      // The folder, not the file: a save that replaces the file would end a watch on the file itself.
      watch.watcher = fs.watch(path.dirname(absolute), { persistent: false }, (_event, name) => {
        if (!name || name === path.basename(absolute)) republish(bot, key, watch)
      })
      watch.watcher.on('error', () => logger.warn(`the folder of bound item ${key} can no longer be watched; publish it again to bind it`))
    } catch {
      logger.warn(`the folder of bound item ${key} cannot be watched`)
    }
  }

  // The bot that owns the session. It publishes itself when it is on a hub, else through each
  // peer bot of this machine that is.
  async function change(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    const receipt = await deliver(bot, input)
    if (receipt instanceof Error) return receipt
    const key = `${receipt.threadId}/${input.id}`
    if (input.op === 'close' || input.bind === false) {
      if (disarm(key)) keepBound(bot)
    } else if (input.bind === true && input.file !== undefined) {
      arm(bot, key, { session: receipt.session, directory: receipt.directory, file: input.file })
      keepBound(bot)
    }
    const { threadId: _thread, session: _session, directory: _directory, ...rest } = receipt
    return bound.has(key) ? { ...rest, bound: true } : rest
  }

  async function deliver(bot: Bot, { bind: _bind, ...input }: ItemInput): Promise<Error | (ItemReceipt & Target)> {
    const t = await target(bot, input, false)
    if (t instanceof Error) return t
    const done = await publish(bot, t, input)
    return done instanceof Error ? done : { ...done, ...t }
  }

  async function publish(bot: Bot, t: Target, input: ItemInput): Promise<Error | ItemReceipt> {
    const { sessionId: _session, threadId: _thread, callerSessionId: _caller, v: _v, ...rest } = input
    if (bot.hubGateway) {
      const done = await hub(bot, t, input)
      // The other chat's copy: wanted, never what the publish stands on.
      if (!(done instanceof Error) && (input.op === 'close' || input.op === 'site' || input.file !== undefined)) {
        await within(COPY_PATIENCE_MS, Promise.all(bot.peerDataDirs.map((dir) => peerCall(dir, { ...rest, sessionId: t.session, ...(done.v && { v: done.v }) }))))
      }
      return done
    }
    if (bot.peerDataDirs.length === 0) {
      // No Workspace: a Briefing is posted in the chat alone (text, pictures, selects or Answer here, Send),
      // and its Send gives the same one turn. Closing one takes its message down.
      if (input.op === 'close' && postedItems(bot).has(`${t.threadId}/${input.id}`)) return post(bot, t, input)
      const file = input.file !== undefined && input.op !== 'close' ? await resolveItemFile({ directory: t.directory, file: input.file }) : null
      const briefing = file && !(file instanceof Error) ? await questionnaire(t, input, file, 'count') : null
      if (briefing instanceof Error) return briefing
      if (briefing || (input.kind === 'briefing' && file instanceof Error)) return file instanceof Error ? file : post(bot, t, input)
      return refuse('Workspace items need a Vocorum hub: this session is only on Discord.')
    }
    let receipt: ItemReceipt | null = null
    let failure = 'The Kimaki on the hub is unavailable. Retry later.'
    for (const dir of bot.peerDataDirs) {
      const result = await peerCall(dir, { ...rest, sessionId: t.session })
      const data = result?.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
      if (result?.ok && data && typeof data['id'] === 'string') receipt = data as ItemReceipt
      else if (data && typeof data['error'] === 'string') failure = data['error']
    }
    if (!receipt) return refuse(failure)
    const here = post(bot, t, { ...input, ...(receipt.v && { v: receipt.v }) }).then((result) => {
      if (result instanceof Error) logger.warn(`item ${input.id} of thread ${t.threadId} is on the hub, not on Discord: ${result.message}`)
    })
    await within(COPY_PATIENCE_MS, here)
    return receipt
  }

  // A peer bot, asked by the bot that owns the session: on the hub it publishes the item, on
  // Discord it posts the file.
  async function copy(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    const { bind: _bind, ...rest } = input
    const t = await target(bot, rest, true)
    if (t instanceof Error) return t
    if (bot.hubGateway) return hub(bot, t, rest)
    const here = await post(bot, t, rest)
    if (here instanceof Error) logger.warn(`item ${input.id} of thread ${t.threadId} was not posted on Discord: ${here.message}`)
    return here
  }

  // Everything this machine published, all threads (GET /hub/workspace/sites): what an agent finds
  // after compaction. A bot not on a hub asks its peer that is.
  async function list(bot: Bot): Promise<Error | { items: unknown[] }> {
    if (bot.hubGateway) {
      const response = await fetch(`${bot.hubGateway}/hub/workspace/sites`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error)
      if (response instanceof Error) return refuse(`The hub did not answer: ${response.message}`)
      if (response.status === 404) return refuse('This Vocorum hub does not list Workspace items yet: it needs an update.')
      const body: unknown = await response.json().catch(() => null)
      const items = body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items) ? (body as { items: unknown[] }).items : null
      return response.ok && items ? { items } : refuse(`The hub refused the list (${response.status}).`)
    }
    for (const dir of bot.peerDataDirs) {
      const result = await peerCall(dir, {}, 'workspace.list')
      const data = result?.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
      if (result?.ok && data && Array.isArray(data['items'])) return { items: data['items'] }
    }
    return refuse('Workspace items need a Vocorum hub: this Kimaki has none.')
  }

  // Watches again what was bound before the restart.
  function start(bot: Bot): () => void {
    resumeAnswers(bot)
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(boundFile(bot), 'utf8'))
      for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
        const { session, directory, file } = (entry ?? {}) as Partial<Bound>
        if (!/^\d{1,20}\/[a-z0-9-]{1,32}$/.test(key) || typeof session !== 'string' || typeof directory !== 'string' || typeof file !== 'string') continue
        arm(bot, key, { session, directory, file })
        // A save made while the bot was down.
        const watch = bound.get(key)
        if (watch) republish(bot, key, watch)
      }
      if (bound.size > 0) logger.log(`${bound.size} bound item(s) watched again`)
    } catch {
      // Nothing bound yet.
    }
    return () => {
      closed = true
      for (const key of [...bound.keys()]) disarm(key)
    }
  }

  return { change, copy, start, list }
}

export type WorkspaceItems = ReturnType<typeof createWorkspaceItems>
