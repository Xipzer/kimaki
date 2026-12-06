// Fork (idea 25): relay without inference. An agent puts a message into another thread with no run there:
//
//   kimaki post --thread T (from session O) ─▶ this bot posts in T on Discord ─▶ the hub bot posts the same in T on Vocorum
//   Xipz clicks a button of it, or replies to it, in T (either chat) ─▶ a prompt to O's thread, never a run in T
//
// The first line of every post names the origin thread and button IDs carry it, so any bot that sees the post
// (another machine's, either chat, after a restart) routes the answer. One choice per post: both copies are
// posted by the same machine's two bots (Discord and hub), and a click on either is claimed at the Discord-side
// bot (<dataDir>/posts.json), which closes both copies; a later click answers "already chosen". The sending side is behind
// `kimaki post-relay on|off` (<dataDir>/post-relay.json); answers to posts that exist are always routed.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type Message } from 'discord.js'

import { fetchConversation, oc, threadOfSession, type Bot } from './bot.ts'
import { ConfigError, DiscordError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { fanOutToPeers } from './mirror.ts'
import { send } from './prompt.ts'
import type { AgentButton } from './thread-reducer.ts'

const logger = createLogger('POST')

export const POST_BUTTON_PREFIX = 'post_button:'
export const POST_INSTRUCTION_KEY = 'kimaki-post-relay'
const HEADER = /^-# post from <#(\d{5,30})>/
const TEXT_LIMIT = 1900
const STYLES = { white: ButtonStyle.Secondary, blue: ButtonStyle.Primary, green: ButtonStyle.Success, red: ButtonStyle.Danger } as const

const settingFile = (dataDir: string) => path.join(dataDir, 'post-relay.json')

export function relayOn(dataDir: string): boolean {
  try {
    return (JSON.parse(fs.readFileSync(settingFile(dataDir), 'utf8')) as { on?: unknown }).on === true
  } catch {
    return false
  }
}

// Ever switched on here: only then do sessions need their instruction entry checked.
function relayKnown(dataDir: string): boolean {
  return fs.existsSync(settingFile(dataDir))
}

export function setRelay(dataDir: string, on: boolean): { on: boolean } {
  fs.writeFileSync(settingFile(dataDir), `${JSON.stringify({ on })}\n`, { mode: 0o600 })
  return { on }
}

export function postHeader(originThreadId: string): string {
  return `-# post from <#${originThreadId}> · replies and clicks go there`
}

// The origin thread of a post, from its text, or null for any other message.
export function postOrigin(content: string | null | undefined): string | null {
  return content?.match(HEADER)?.[1] ?? null
}

export function postChunks(text: string, limit = TEXT_LIMIT): string[] {
  const out: string[] = []
  let rest = text.trim()
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit / 2) cut = limit
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest || out.length === 0) out.push(rest)
  return out
}

export const POST_INSTRUCTIONS = [
  'Relay without a run (`kimaki post`): to tell another thread something it does not need to act on (landed, done,',
  'heads-up), or to put a question or a choice in front of Xipz in an orchestrator thread, run',
  "`kimaki post --thread <id> --text '...' [--button 'Label[:color]'] [--file <path>]` instead of `kimaki send`.",
  'It shows in that thread on Discord and Vocorum without waking its agent. His clicks on its buttons and his',
  'replies to it come back to you as a new prompt. Use `kimaki send` only when the receiving agent must do or answer',
  'something itself. `kimaki send --fyi` is the same as a post.',
].join('\n')

export type PostInput = {
  threadId: string
  text: string
  buttons: readonly AgentButton[]
  files: ReadonlyArray<{ uri: string; name: string }>
  originSessionId?: string
  originThreadId?: string
  mirrored?: boolean
  // Same on both copies of one post.
  postId?: string
  // From the other chat: the session of the thread posted in, whose thread here may have another ID.
  targetSessionId?: string
}

type PostRecord = { threadId: string; messageIds: string[]; at: number; chosen?: { label: string; user: string } }
const KEEP_MS = 30 * 86_400_000
const postsFile = (dataDir: string) => path.join(dataDir, 'posts.json')

function readPosts(dataDir: string): Record<string, PostRecord> {
  try {
    return JSON.parse(fs.readFileSync(postsFile(dataDir), 'utf8')) as Record<string, PostRecord>
  } catch {
    return {}
  }
}

function writePosts(dataDir: string, posts: Record<string, PostRecord>) {
  const now = Date.now()
  const kept = Object.fromEntries(Object.entries(posts).filter(([, record]) => now - record.at < KEEP_MS))
  fs.writeFileSync(postsFile(dataDir), `${JSON.stringify(kept)}\n`, { mode: 0o600 })
}

// Marks the post chosen here (synchronous: two clicks in this process cannot both win) and closes this bot's copy.
export async function claimPost(bot: Bot, { postId, label, user }: { postId: string; label: string; user: string }): Promise<{ chosen: boolean; label: string }> {
  const posts = readPosts(bot.dataDir)
  const record = posts[postId]
  if (record?.chosen) return { chosen: false, label: record.chosen.label }
  posts[postId] = { threadId: record?.threadId ?? '', messageIds: record?.messageIds ?? [], at: record?.at ?? Date.now(), chosen: { label, user } }
  writePosts(bot.dataDir, posts)
  const last = record?.messageIds.at(-1)
  if (record?.threadId && last) {
    const thread = await fetchConversation(bot, record.threadId)
    const message = thread instanceof Error ? null : await thread.messages.fetch(last).catch(() => null)
    if (message && message.components.length > 0) {
      await message.edit({ content: `${message.content}\n-# ${user} chose **${label}**`, components: [] }).catch((error: Error) => logger.warn(`close post ${postId}`, error))
    }
  }
  return { chosen: true, label }
}

async function claimAtPeer(bot: Bot, input: { postId: string; label: string; user: string }): Promise<{ chosen: boolean; label: string } | null> {
  for (const dir of bot.peerDataDirs) {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) continue
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/post.claim`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15_000),
    }).catch((error: Error) => error)
    if (response instanceof Error || !response.ok) continue
    const body = await response.json().catch(() => null) as { data?: { chosen?: unknown; label?: unknown } } | null
    if (typeof body?.data?.chosen === 'boolean' && typeof body.data.label === 'string') return { chosen: body.data.chosen, label: body.data.label }
  }
  return null
}

// One winner per post across both copies: the Discord-side bot decides, the hub side asks it (or decides alone
// when it cannot be reached).
async function claim(bot: Bot, input: { postId: string; label: string; user: string }): Promise<{ chosen: boolean; label: string }> {
  if (!bot.hubUrl || bot.peerDataDirs.length === 0) {
    const local = await claimPost(bot, input)
    if (local.chosen) fanOutToPeers(bot, 'post.claim', input)
    return local
  }
  const decided = await claimAtPeer(bot, input)
  if (decided && !decided.chosen) {
    await claimPost(bot, { ...input, label: decided.label })
    return decided
  }
  return claimPost(bot, input)
}

export async function post(bot: Bot, input: PostInput): Promise<Error | { threadId: string; originThreadId: string; messageIds: string[] }> {
  if (!input.mirrored && !relayOn(bot.dataDir)) return new ConfigError({ reason: 'Post relay is off on this bot. Turn it on with `kimaki post-relay on`, or use kimaki send' })
  // Each chat has its own thread for a session: sessions map the threads of the other chat to this one's.
  const origin = (input.originSessionId ? threadOfSession(bot, input.originSessionId) : null) ?? input.originThreadId ?? null
  const threadId = (input.targetSessionId ? threadOfSession(bot, input.targetSessionId) : null) ?? input.threadId
  if (!origin) return new ConfigError({ reason: 'No origin thread: run it from an agent shell, or pass --from-session <session or thread>' })
  if (origin === threadId) return new ConfigError({ reason: 'A post goes to another thread than its origin' })
  if (!input.text.trim() && input.files.length === 0) return new ConfigError({ reason: 'Nothing to post: pass --text or --file' })
  const files = input.files.map((file) => ({ attachment: file.uri.startsWith('file:') ? fileURLToPath(file.uri) : file.uri, name: file.name }))
  const missing = files.find((file) => !fs.existsSync(file.attachment))
  if (missing) return new ConfigError({ reason: `No such file: ${missing.attachment}` })
  const postId = input.postId ?? crypto.randomBytes(6).toString('hex')
  // The other chat shows the same post (same origin, same buttons, same post ID).
  if (!input.mirrored) {
    const { roots } = bot.store.getState()
    fanOutToPeers(bot, 'post', { ...input, threadId, originThreadId: origin, originSessionId: roots[origin] ?? input.originSessionId, targetSessionId: roots[threadId], postId, mirrored: true })
  }
  const thread = await fetchConversation(bot, threadId)
  if (thread instanceof Error) return thread
  const chunks = postChunks(input.text)
  const row = input.buttons.length > 0
    ? new ActionRowBuilder<ButtonBuilder>().addComponents(input.buttons.map((button, index) =>
      new ButtonBuilder().setCustomId(`${POST_BUTTON_PREFIX}${origin}:${postId}:${index}`).setLabel(button.label).setStyle(STYLES[button.color])))
    : null
  const messageIds: string[] = []
  for (const [index, chunk] of chunks.entries()) {
    const last = index === chunks.length - 1
    const sent = await thread.send({
      content: `${postHeader(origin)}\n${chunk}`.trim(),
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
      ...(last && files.length > 0 && { files }),
      ...(last && row && { components: [row] }),
    }).catch((cause) => new DiscordError({ operation: `post in ${threadId}`, cause }))
    if (sent instanceof Error) return sent
    messageIds.push(sent.id)
  }
  if (input.buttons.length > 0) {
    const posts = readPosts(bot.dataDir)
    posts[postId] = { ...posts[postId], threadId, messageIds, at: Date.now() }
    writePosts(bot.dataDir, posts)
  }
  logger.log(`post from thread ${origin} in thread ${threadId}: ${messageIds.length} message(s), ${input.buttons.length} button(s), no run`)
  return { threadId, originThreadId: origin, messageIds }
}

// A click on a post's button: the origin thread gets it as a click; the post shows who chose what.
async function clickPostButton(bot: Bot, interaction: ButtonInteraction) {
  const [origin = '', postId = '', index = '0'] = interaction.customId.slice(POST_BUTTON_PREFIX.length).split(':')
  const label = ('label' in interaction.component && interaction.component.label) || `option ${Number(index) + 1}`
  await interaction.deferUpdate().catch(() => undefined)
  const claimed = await claim(bot, { postId, label, user: interaction.user.username })
  if (!claimed.chosen) {
    await interaction.message.edit({ components: [] }).catch(() => undefined)
    return interaction.followUp({ content: `Already chosen: ${claimed.label}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const where = interaction.channel && 'name' in interaction.channel ? interaction.channel.name : interaction.channelId
  const result = await send(bot, {
    threadId: origin,
    prompt: `User clicked: ${label}\n\n(on your post in "${where}", thread ${interaction.channelId})`,
    user: [interaction.user.id],
  }, { clicked: true })
  if (result instanceof Error) {
    logger.warn(`click on a post in ${interaction.channelId} for ${origin}`, result)
    return interaction.followUp({ content: `Could not reach the thread of this post: ${result.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const fresh = await interaction.message.fetch().catch(() => interaction.message)
  if (fresh.components.length > 0) await fresh.edit({ content: `${fresh.content}\n-# ${interaction.user.username} chose **${label}**`, components: [] }).catch(() => undefined)
}

export const postRoutes: InteractionRoutes = { buttons: { [POST_BUTTON_PREFIX]: clickPostButton } }

// A reply to a post goes to the post's origin as the person's message; the thread it was written in is not woken.
// Returns true when the message was a reply to a post (handled), false otherwise.
export async function routePostReply(bot: Bot, message: Message, files: ReadonlyArray<{ uri: string; name: string }>): Promise<boolean> {
  const referenced = message.reference?.messageId
  if (!referenced || !message.channel.isTextBased()) return false
  const target = await message.channel.messages.fetch(referenced).catch(() => null)
  if (!target?.author.bot) return false
  const origin = postOrigin(target.content)
  if (!origin || origin === message.channelId) return false
  const where = 'name' in message.channel ? message.channel.name : message.channelId
  const result = await send(bot, {
    threadId: origin,
    prompt: `${message.content.trim() || '(files)'}\n\n(reply to your post in "${where}", thread ${message.channelId})`,
    user: [message.author.id],
    files: [...files],
  }, { person: true, username: message.author.username })
  if (result instanceof Error) {
    logger.warn(`reply to a post in ${message.channelId} for ${origin}`, result)
    await message.reply({ content: `-# Could not reach the thread of this post: ${result.message}`, allowedMentions: { parse: [] } }).catch(() => undefined)
    return true
  }
  await message.react('📨').catch(() => undefined)
  logger.log(`reply to a post in thread ${message.channelId} sent to thread ${origin}, no run in ${message.channelId}`)
  return true
}

// Our own posts (and other machines') are never prompts.
export function isPost(message: Pick<Message, 'author' | 'content'>): boolean {
  return message.author.bot && postOrigin(message.content) !== null
}

// The instruction entry of a session follows the setting, checked once per session per process.
const synced = new WeakMap<Bot, Map<string, boolean>>()
export async function syncPostInstructions(bot: Bot, sessionId: string): Promise<void> {
  if (!relayKnown(bot.dataDir)) return
  const on = relayOn(bot.dataDir)
  const seen = synced.get(bot) ?? new Map<string, boolean>()
  synced.set(bot, seen)
  if (seen.get(sessionId) === on) return
  seen.set(sessionId, on)
  const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
  if (listed instanceof Error) return void seen.delete(sessionId)
  const current = listed.find((entry) => entry.key === POST_INSTRUCTION_KEY)
  const result = on
    ? current?.value === POST_INSTRUCTIONS ? null : await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: POST_INSTRUCTION_KEY, value: POST_INSTRUCTIONS }))
    : current ? await oc(bot, 'instructions.entry.remove', (client) => client.session.instructions.entry.remove({ sessionID: sessionId, key: POST_INSTRUCTION_KEY })) : null
  if (result instanceof Error) {
    seen.delete(sessionId)
    logger.warn(`post instructions of ${sessionId}`, result)
  }
}
