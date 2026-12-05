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
//
// A file whose bytes did not change is not sent again, so a page that is saved often adds no versions.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ButtonInteraction } from 'discord.js'
import { z } from 'zod'

import { oc, readMarker, type Bot } from './bot.ts'
import { maskSecrets } from './board-mask.ts'
import { ConfigError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'

const logger = createLogger('WORKSPACE')

const sessionId = z.string().min(1).max(160)
export const itemInput = z
  .object({
    op: z.enum(['put', 'show', 'close']),
    id: z.string().regex(/^[a-z0-9-]{1,32}$/, 'An item id is 1 to 32 of a-z, 0-9 and -'),
    sessionId: sessionId.optional(),
    threadId: z.string().regex(/^\d{1,20}$/).optional(),
    callerSessionId: sessionId.optional(),
    kind: z.enum(['html', 'doc']).optional(),
    title: z.string().min(1).optional(),
    file: z.string().min(1).optional(),
    show: z.boolean().optional(),
  })
  .strict()
  .refine((x) => !!x.sessionId !== !!x.threadId, 'Specify just one root session or thread.')
  .refine((x) => x.op !== 'put' || x.file !== undefined, 'Give the file to publish.')
export type ItemInput = z.infer<typeof itemInput>
export type ItemReceipt = { id: string; v?: number; closed?: boolean; unchanged?: boolean; shown?: boolean; url?: string }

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
export async function inspectFile({ absolute, text }: { absolute: string; text: boolean }): Promise<{ digest: string; secret: boolean }> {
  const hash = crypto.createHash('sha256')
  const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const piece = Buffer.alloc(SCAN_PIECE)
    let position = 0
    let hashed = 0
    let secret = false
    for (;;) {
      const { bytesRead } = await handle.read(piece, 0, piece.length, position)
      if (bytesRead === 0) break
      // Bytes of the overlap were hashed with the piece before.
      hash.update(piece.subarray(hashed - position, bytesRead))
      hashed = position + bytesRead
      if (text && !secret) {
        const part = piece.subarray(0, bytesRead).toString('utf8')
        secret = maskSecrets(part) !== part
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

async function peerCall(dir: string, body: Record<string, unknown>): Promise<{ ok: boolean; data: unknown } | null> {
  try {
    const read = (name: string) => fs.promises.readFile(path.join(dir, name), 'utf8')
    const [token, port] = await Promise.all([read('lock-token'), read('lock-port')])
    if (!/^\d{1,5}$/.test(port.trim())) return null
    const response = await fetch(`http://127.0.0.1:${Number(port)}/kimaki/workspace.copy`, {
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
  const result = await send(
    bot,
    { threadId: interaction.channelId, prompt: `Workspace ${item}: ${name}${data}`, ...(typeof user['id'] === 'string' && { user: [user['id']] }) },
    { localOnly: true, ...(typeof user['name'] === 'string' && user['name'] && { username: user['name'] }) },
  )
  if (result instanceof Error) logger.warn(`action ${name} of item ${item} in thread ${interaction.channelId}`, result)
  else logger.log(`item ${item} v${version} of thread ${interaction.channelId}: ${name} by ${typeof user['name'] === 'string' ? user['name'] : 'someone'}`)
}

export const itemActionRoutes: InteractionRoutes = { buttons: { [ITEM_ACTION_PREFIX]: press } }

export function createWorkspaceItems() {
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
    if (input.op === 'close') {
      const closed = await answer(await fetch(url, { method: 'DELETE', headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(30_000) }).catch((error: Error) => error))
      if (closed instanceof Error) return closed
      remember(bot, key, null)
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
    const kind = file.type === 'text/html' ? 'html' : 'doc'
    if (input.kind && input.kind !== kind) return refuse(kind === 'html' ? 'An .html file is a page: publish it as kind html.' : 'Kind html needs one self-contained .html file.')
    if (input.title && maskSecrets(input.title) !== input.title) return refuse('The title holds what looks like a secret. Change it and publish again.')
    const { digest, secret } = await inspectFile({ absolute: file.absolute, text: TEXT.test(file.type) })
    // Refused whole, never masked: a page must not silently differ from what was written.
    if (secret) return refuse('The file holds what looks like a secret (a key, token or password). Remove it and publish again.')
    const before = remembered(bot).get(key)
    const show = input.show === true || input.op === 'show'
    if (before && before.digest === digest && (input.title ?? before.title) === before.title) {
      if (!show) return { id: input.id, v: before.v, unchanged: true }
      const looked = await look()
      // A hub from before the show route: the file is sent again with the request to look.
      if (!(looked instanceof Error)) return { ...looked, unchanged: true }
    }
    const published = await answer(
      await fetch(url, {
        method: 'PUT',
        headers: {
          authorization: `Bot ${bot.token}`,
          'content-type': file.type,
          'x-ws-kind': kind,
          ...(input.title && { 'x-ws-title': encodeURIComponent(input.title) }),
          ...(show && { 'x-ws-show': '1' }),
        },
        // Read from disk as it is sent: an item has no size limit.
        body: await fs.openAsBlob(file.absolute),
        signal: AbortSignal.timeout(10 * 60_000),
      }).catch((error: Error) => error),
    )
    if (published instanceof Error) return published
    const v = typeof published['v'] === 'number' ? published['v'] : 0
    remember(bot, key, { digest, v, title: input.title ?? before?.title ?? null, at: Date.now() })
    logger.log(`published item ${input.id} v${v} (${kind}, ${file.size} bytes) to thread ${t.threadId}`)
    return { id: input.id, v, ...(show && { shown: true }), ...(typeof published['url'] === 'string' && { url: published['url'] }) }
  }

  // The bot that owns the session. It publishes itself when it is on a hub, else through each
  // peer bot of this machine that is.
  async function change(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    const t = await target(bot, input, false)
    if (t instanceof Error) return t
    if (bot.hubGateway) return hub(bot, t, input)
    if (bot.peerDataDirs.length === 0) return refuse('Workspace items need a Vocorum hub: this session is only on Discord.')
    let receipt: ItemReceipt | null = null
    let failure = 'The Kimaki on the hub is unavailable. Retry later.'
    for (const dir of bot.peerDataDirs) {
      const { sessionId: _session, threadId: _thread, callerSessionId: _caller, ...rest } = input
      const result = await peerCall(dir, { ...rest, sessionId: t.session })
      const data = result?.data && typeof result.data === 'object' ? (result.data as Record<string, unknown>) : null
      if (result?.ok && data && typeof data['id'] === 'string') receipt = data as ItemReceipt
      else if (data && typeof data['error'] === 'string') failure = data['error']
    }
    return receipt ?? refuse(failure)
  }

  // A peer bot on the hub, asked by the bot that owns the session.
  async function copy(bot: Bot, input: ItemInput): Promise<Error | ItemReceipt> {
    if (!bot.hubGateway) return refuse('This Kimaki is not on a Vocorum hub.')
    const t = await target(bot, input, true)
    if (t instanceof Error) return t
    return hub(bot, t, input)
  }

  return { change, copy }
}

export type WorkspaceItems = ReturnType<typeof createWorkspaceItems>
