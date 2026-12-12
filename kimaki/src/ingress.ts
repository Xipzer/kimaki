// Discord ingress (spec 4): gates every messageCreate, parses it into a Route
// and calls actions. Gates, in order: webhooks and our own messages (except
// remote send envelopes), system messages (a thread rename only sets the
// session title), channel ownership (only channels mapped in this
// machine's SQLite), permission (other bots need the Kimaki role).
// Messages of one channel are handled in arrival order, after OpenCode is ready.
//
// Messages sent while the bot was offline are not fetched here: gateway-proxy
// buffers MESSAGE_* and THREAD_* events for a disconnected client (200 max)
// and replays them after the next READY, and discord.js RESUME replays short
// drops. Both arrive as normal messageCreate events. The listener is
// registered before login so the replayed events are not missed.
//
// Attachments become prompt files; voice messages are transcribed into the
// same Route as text. Edits and deletes of queued messages update the queue.
//
// A voice message gets one subtext status reply while transcription rounds fail
// ("retrying in 4s"). It is deleted on success, or becomes the error with a Retry
// button (custom id voice_retry:<messageId>) that handles the voice message again.
// A voice message sent while the bot was offline gets no reply: replying
// `retranscribe` to it (or any voice message) handles it again the same way.

import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ChannelType,
  Events,
  GuildMember,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
  type Attachment,
  type ButtonInteraction,
  type Guild,
  type Message,
  ButtonStyle,
} from 'discord.js'
import * as errore from 'errore'

import { isCoordinatorChannel, oc, projectOf, workingDirectory, type Bot, type PromptFile } from './bot.ts'
import { asSubtext, button, buttonRow, formatError, NOTIFY_MESSAGE_FLAGS, SILENT_MESSAGE_FLAGS } from './format-parts.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { parseInput, sendInput } from './lock-routes.ts'
import { cancelQueuedPrompt, dispatch, requeueEdited, send } from './prompt.ts'
import { cacheVoiceSource, fanOutToPeers } from './mirror.ts'
import { loadPeerBindings, missingSession } from './peer-bindings.ts'
import { REMOTE_PROMPT_FILE, REMOTE_RESULT_PREFIX, REMOTE_SEND_PREFIX } from './remote-send.ts'
import { echoPayloads, formatEcho, queuedItemFor } from './queue.ts'
import { parseTextMessage, type Route } from './routes.ts'
import { primaryAgents, startCoordinator, startSession } from './sessions.ts'
import { isVoiceAttachment, parseVoiceMessage, transcribe, voiceFailureText, voiceMediaType, VoiceNoteIncompleteError, type AttachmentLike } from './voice.ts'
import { attachmentName, type VoiceNote } from './voice-note.ts'
import { createDeliveries, withDelivery, type Capture } from './delivery.ts'
import { obligationReceipt } from './obligation.ts'
import { isPost, routePostReply } from './post-relay.ts'
import { copyAllowed } from './discord-copy.ts'

const logger = createLogger('INGRESS')
// Fork (delivery.ts): the send choice a Vocorum hub puts beside a message.
// Later messages of the channel wait for downloads (createIngress).
const DOWNLOAD_TIMEOUT_MS = 60_000
const VOICE_RETRY_PREFIX = 'voice_retry:'

// Owner, Administrator, Manage Server, or a role named "Kimaki"; with
// --allow-all-users every member. A role named "no-kimaki" always denies.
// Missing member data fails closed.
export async function canUseKimaki(
  bot: Pick<Bot, 'allowAllUsers'>,
  { guild, userId }: { guild: Guild; userId: string },
): Promise<boolean> {
  const member = await guild.members.fetch({ user: userId, force: true }).catch((error: Error) => error)
  if (member instanceof Error) {
    // Still denied, but say why: a REST failure must not look like a missing role.
    logger.warn(`cannot check Kimaki permission of ${userId}`, member)
    return false
  }
  if (!(member instanceof GuildMember)) return false
  return memberCanUseKimaki(bot, member)
}

// Fork: an interaction carries the member too. Checking it from that, not a REST fetch, lets the handler
// acknowledge within Discord's 3 s even while Discord's API is slow (a click "didn't respond in time").
export function interactionCanUseKimaki(bot: Pick<Bot, 'allowAllUsers'>, { guild, member, userId }: { guild: Guild; member: unknown; userId: string }): Promise<boolean> {
  if (member instanceof GuildMember) return Promise.resolve(memberCanUseKimaki(bot, member))
  return canUseKimaki(bot, { guild, userId })
}

// MESSAGE_CREATE carries the author's current roles: no REST fetch on the hot path.
// Discord omits the member only for webhook and ephemeral messages, which never get here.
function authorCanUseKimaki(bot: Bot, message: Message<true>): Promise<boolean> {
  if (message.member instanceof GuildMember) return Promise.resolve(memberCanUseKimaki(bot, message.member))
  return canUseKimaki(bot, { guild: message.guild, userId: message.author.id })
}

function memberCanUseKimaki(bot: Pick<Bot, 'allowAllUsers'>, member: GuildMember): boolean {
  const roleNames = member.roles.cache.map((role) => role.name.toLowerCase())
  if (roleNames.includes('no-kimaki')) return false
  // Other bots are opt-in: only the Kimaki role lets them in, never admin rights or --allow-all-users.
  if (member.user.bot) return roleNames.includes('kimaki')
  if (bot.allowAllUsers) return true
  if (member.guild.ownerId === member.id) return true
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true
  return roleNames.includes('kimaki')
}

// Attachments are saved under <dataDir>/attachments/<messageId>/ and sent as
// file:// URIs; OpenCode reads them into the prompt (images are resized there).
async function saveAttachments({
  dataDir,
  messageId,
  attachments,
}: {
  dataDir: string
  messageId: string
  attachments: readonly Attachment[]
}): Promise<AttachmentError | PromptFile[]> {
  if (attachments.length === 0) return []
  const directory = path.join(dataDir, 'attachments', messageId)
  const created = await fs.promises
    .mkdir(directory, { recursive: true })
    .catch((e) => new AttachmentError({ file: directory, cause: e }))
  if (created instanceof Error) return created
  const saved: PromptFile[] = []
  for (const [index, attachment] of attachments.entries()) {
    const source = { id: attachment.id, ...(attachment.contentType && { contentType: attachment.contentType }) }
    // One unreachable file must not drop the user's whole message: send it without that file.
    const bytes = await downloadWithRetry(attachment.url)
    if (bytes instanceof Error) {
      logger.warn(`attachment ${attachment.name} of message ${messageId} not downloaded`, bytes)
      saved.push({ uri: '', name: attachment.name, source, missing: true })
      continue
    }
    // Index prefix: two attachments may share a name.
    const file = path.join(directory, `${index}-${path.basename(attachment.name) || 'attachment'}`)
    const written = await fs.promises
      .writeFile(file, bytes)
      .catch((e) => new AttachmentError({ file: attachment.name, cause: e }))
    if (written instanceof Error) return written
    saved.push({ uri: pathToFileURL(file).href, name: attachment.name, source })
  }
  return saved
}

class AttachmentError extends errore.createTaggedError({
  name: 'AttachmentError',
  message: 'Could not download attachment $file',
}) {}

async function remotePromptText(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error(`HTTP ${response.status}`) })
  return response.text().catch((cause) => new AttachmentError({ file: REMOTE_PROMPT_FILE, cause }))
}

// Fork: a slow or flaky link to Discord's CDN (connect timeouts, resets) gets four tries over about 20 s
// before the message goes on without the file. A 4xx answer is final.
// KIMAKI_DOWNLOAD_RETRY_SCALE: tests shorten the waits.
const RETRY_SCALE = Number(process.env['KIMAKI_DOWNLOAD_RETRY_SCALE'] ?? 1)
export async function downloadWithRetry(url: string, { delays = [2_000, 5_000, 12_000].map((ms) => ms * RETRY_SCALE), get = download }: { delays?: readonly number[]; get?: (url: string) => Promise<AttachmentError | Buffer> } = {}): Promise<AttachmentError | Buffer> {
  let result = await get(url)
  for (const delay of delays) {
    if (!(result instanceof Error) || /\(HTTP 4\d\d\)/.test(result.message)) return result
    logger.log(`attachment download failed (${result.message}), trying again in ${delay / 1000}s`)
    await sleep(delay)
    result = await get(url)
  }
  return result
}

async function download(url: string): Promise<AttachmentError | Buffer> {
  // The URL carries a signature: errors name the host only.
  const file = URL.canParse(url) ? new URL(url).host : 'attachment'
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch((e) => new AttachmentError({ file, cause: e }))
  if (response instanceof Error) return response
  if (!response.ok) return new AttachmentError({ file: `${file} (HTTP ${response.status})` })
  const body = await response.arrayBuffer().catch((e) => new AttachmentError({ file, cause: e }))
  if (body instanceof Error) return body
  return Buffer.from(body)
}

function attachmentLike(attachment: Attachment): AttachmentLike {
  return {
    contentType: attachment.contentType,
    name: attachment.name,
    duration: attachment.duration,
    waveform: attachment.waveform,
    width: attachment.width,
    height: attachment.height,
  }
}

// Voice: transcribe first. The transcription picks the route (spec 9.4).
async function voiceRoute(
  bot: Bot,
  { message, attachment, directory, inSession, onRetry }: { message: Message; attachment: Attachment; directory: string; inSession: boolean; onRetry: (text: string) => void },
): Promise<Error | { route: Route; voiceNote: VoiceNote }> {
  let audio = await downloadWithRetry(attachment.url)
  // A hub answers 404 for a file that holds fewer bytes than its row: the same thing as a short download.
  if (audio instanceof Error) return /\(HTTP 4(04|10)\)/.test(audio.message) ? new VoiceNoteIncompleteError({ state: 'incomplete', cause: audio }) : audio
  // Fork: fewer bytes than the message states (or none) is not the voice note. One more try, then say so:
  // sending it on gets the person a backend's error about a file they never saw.
  const whole = (bytes: Buffer) => bytes.length > 0 && !(attachment.size > 0 && bytes.length < attachment.size)
  if (!whole(audio)) {
    logger.warn(`voice message ${message.id}: ${audio.length} of ${attachment.size} bytes arrived, downloading again`)
    const again = await downloadWithRetry(attachment.url)
    if (!(again instanceof Error)) audio = again
    if (!whole(audio)) return new VoiceNoteIncompleteError({ state: audio.length === 0 ? 'empty' : 'incomplete' })
  }
  const agents = await primaryAgents(bot, directory)
  if (agents instanceof Error) return agents
  const contentType = voiceMediaType(attachment)
  const result = await transcribe({
    db: bot.db,
    token: bot.token,
    opencodeDbFile: bot.opencodeDbFile,
    baseUrls: bot.transcriptionBaseUrls,
    audio,
    mediaType: contentType,
    directory,
    // The ID is what switchAgent and session.create take.
    agents: agents.map((agent) => ({ name: agent.id, description: agent.description ?? '' })),
    inSession,
    onRetry: ({ delayMs, attempt }) => onRetry(`transcription failed, retrying in ${delayMs / 1000}s (attempt ${attempt})`),
  })
  if (result instanceof Error) return result
  logger.log(`voice message ${message.id} -> ${result.route}${result.agent ? ` (${result.agent})` : ''}`)
  const voiceNote: VoiceNote = {
    transcript: result.transcription,
    ...(attachment.duration !== null && Number.isFinite(attachment.duration) && attachment.duration >= 0 && { durationSecs: attachment.duration }),
    attachment: { id: attachment.id, name: attachmentName(attachment.name), contentType },
  }
  // Reuse the transcription download. It is never a second model input or a second CDN request.
  if (!bot.hubUrl && bot.peerDataDirs.length) await cacheVoiceSource(bot.dataDir, message.id, attachment.id, audio)
  return { route: parseVoiceMessage(result), voiceNote }
}

// The one status reply under a voice message. `initial` is the error message whose Retry was clicked.
// Steps run in order, so a slow edit never lands after the delete.
function voiceStatus(message: Message, initial: Message | null) {
  let current = Promise.resolve(initial)
  const step = (next: (status: Message | null) => Promise<Message | null>) => {
    current = current.then((status) =>
      next(status).catch((error: Error) => {
        logger.warn(`voice status of ${message.id}`, error)
        return status
      }),
    )
    return current
  }
  // Only the error has the Retry button and notifies.
  const put = ({ content, failed }: { content: string; failed: boolean }) => {
    const components = failed ? [buttonRow([button({ customId: `${VOICE_RETRY_PREFIX}${message.id}`, label: 'Retry', style: ButtonStyle.Success })])] : []
    const flags = failed ? NOTIFY_MESSAGE_FLAGS : SILENT_MESSAGE_FLAGS
    return step((status) => (status ? status.edit({ content, components }) : message.reply({ content, components, flags, allowedMentions: { parse: [] } })))
  }
  return {
    retrying: (text: string) => put({ content: asSubtext(text), failed: false }),
    failed: (error: Error) => {
      logger.error(`voice message ${message.id} failed`, error)
      return put({ content: formatError(voiceFailureText(error)), failed: true })
    },
    clear: () =>
      step(async (status) => {
        await status?.delete()
        return null
      }),
  }
}

// The error reply stays where it is: it shows the retry status, then goes away or shows the new error.
async function clickVoiceRetry(bot: Bot, interaction: ButtonInteraction) {
  const messageId = interaction.customId.slice(VOICE_RETRY_PREFIX.length)
  const voice = interaction.channel ? await interaction.channel.messages.fetch(messageId).catch(() => null) : null
  if (!voice) {
    await interaction.reply({ content: 'The voice message no longer exists', flags: MessageFlags.Ephemeral })
    return
  }
  await interaction.update({ content: asSubtext('transcribing again'), components: [] })
  bot.features.ingress.retry(bot, { message: voice, status: interaction.message })
}

export const voiceRetryRoutes: InteractionRoutes = { buttons: { [VOICE_RETRY_PREFIX]: clickVoiceRetry } }

// The voice message a `retranscribe` reply points at, else null (issue #263).
async function retranscribeTarget(message: Message): Promise<Message | null> {
  if (!message.reference?.messageId || message.attachments.size > 0 || message.content.trim().toLowerCase() !== 'retranscribe') return null
  const replied = await message.fetchReference().catch(() => null)
  return replied?.attachments.some((attachment) => isVoiceAttachment(attachmentLike(attachment))) ? replied : null
}

// A remote send envelope another machine's `kimaki send` posted in a channel this bot owns.
async function handleRemoteEnvelope(bot: Bot, { message, channelId, threadId }: { message: Message; channelId: string; threadId: string | null }) {
  const footer = message.embeds[0]?.footer?.text
  if (!footer?.startsWith(REMOTE_SEND_PREFIX)) return
  const decoded = errore.try(
    () => ({ value: JSON.parse(footer.slice(REMOTE_SEND_PREFIX.length)) as unknown }),
    (cause) => new AttachmentError({ file: 'remote envelope', cause }),
  )
  if (decoded instanceof Error) return
  const value = decoded.value
  if (!value || typeof value !== 'object') return
  if (!('requestId' in value) || typeof value.requestId !== 'string' || !/^[0-9a-f]{16}$/.test(value.requestId)) return
  if (!('options' in value) || !value.options || typeof value.options !== 'object' || Array.isArray(value.options)) return
  const promptInFile = 'promptFile' in value && value.promptFile === REMOTE_PROMPT_FILE
  const first = message.attachments.first()
  const promptAttachment = promptInFile && first?.name === REMOTE_PROMPT_FILE ? first : undefined
  // Never fall back to the truncated preview in the message content.
  const prompt = !promptInFile
    ? message.content
    : promptAttachment
      ? await remotePromptText(promptAttachment.url)
      : new AttachmentError({ file: REMOTE_PROMPT_FILE, cause: new Error('missing from the remote envelope') })
  const target = threadId ? { threadId } : { channelId }
  const input = prompt instanceof Error ? prompt : parseInput(sendInput, { ...value.options, ...target, prompt })
  const attachments = [...message.attachments.values()].filter((attachment) => attachment !== promptAttachment)
  const saved = await saveAttachments({ dataDir: bot.dataDir, messageId: message.id, attachments })
  // A remote send is all or nothing: the sender retries the whole envelope.
  const lost = saved instanceof Error ? null : saved.find((file) => file.missing)
  const files = lost ? new AttachmentError({ file: lost.name }) : saved
  const result = input instanceof Error ? input : files instanceof Error ? files : await send(bot, { ...input, files }, { localOnly: true, shownIn: message.id })
  const answer = JSON.stringify(result instanceof Error ? { error: result.message } : result)
  await message
    .reply({
      content: result instanceof Error ? formatError(result.message) : asSubtext(`Delivered to <#${result.threadId}>`),
      embeds: [{ footer: { text: `${REMOTE_RESULT_PREFIX}${value.requestId}:${answer}` } }],
      allowedMentions: { parse: [] },
      // The data is in the embed: SuppressEmbeds would hide it.
      flags: MessageFlags.SuppressNotifications,
    })
    .catch((error: Error) => logger.warn(`remote acknowledgment`, error))
}

// `statusMessage`: set when a Retry click handles a voice message again.
async function handleMessage(bot: Bot, { message, statusMessage = null, captured = {} }: { message: Message; statusMessage?: Message | null; captured?:Capture }) {
  const receipt = obligationReceipt(bot,captured.obligation,message.id,message.channelId)
  if (!receipt) return
  const channel = message.channel
  const thread = channel.isThread() ? channel : null
  const channelId = thread ? thread.parentId : channel.id
  if (!channelId || !message.inGuild()) return receipt(null,'This message is outside a project channel.')

  const project = await projectOf(bot, channelId)
  if (project instanceof Error) { logger.warn(project); return receipt(null,'I could not read the project for this channel.') }
  if (!project) return receipt(null,'No project is connected to this channel.')
  if (project.channel_type === 'voice') {
    // The text chat of the voice channel talks to the running call.
    receipt(null,'Voice channel text goes to the call, not an agent session.')
    if (message.author.bot || thread || !(await authorCanUseKimaki(bot, message))) return
    bot.features.voiceCalls.text(bot, {
      guildId: message.guild.id,
      channelId,
      author: { id: message.author.id, username: message.author.username },
      content: message.content,
    })
    return
  }
  // Fork (post-relay.ts): a post never starts a run, from this bot or another machine's.
  if (isPost(message)) return receipt(null,'A post does not start an agent session.')
  if (message.author.id === bot.discord.user?.id) {
    receipt(null,'Bot messages do not start agent sessions.')
    return handleRemoteEnvelope(bot, { message, channelId, threadId: thread?.id ?? null })
  }
  if (!(await authorCanUseKimaki(bot, message))) {
    logger.log(`ignoring ${message.author.username}: no Kimaki permission`)
    return receipt(null,'You do not have permission to use this agent.')
  }
  // Fork (discord-copy.ts): with the Discord copy off here, the conversation is on the hub only.
  if (!copyAllowed(bot, thread?.id ?? channelId)) {
    receipt(null,'The Discord copy is turned off. Continue in Vocorum.')
    await message.reply({ content: asSubtext('This conversation continues in Vocorum only: its Discord copy is turned off.'), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
    return
  }
  const replied = await retranscribeTarget(message)
  if (replied) {
    receipt(null,'This is a transcription request for an earlier message.')
    return handleMessage(bot, { message: replied })
  }
  // A coordinator channel has its root session under the channel ID.
  const coordinator = !thread && isCoordinatorChannel(bot, channelId)
  if (thread) loadPeerBindings(bot,thread.id)
  const sessionId = bot.store.getState().roots[thread?.id ?? (coordinator ? channelId : '')]
  if (thread && !sessionId) {
    receipt(null,missingSession)
    // A thread this bot opened has lost its session: say so instead of dropping the message.
    if ((bot.hubGateway || thread.ownerId === bot.discord.user?.id) && !message.author.bot) {
      if (bot.hubGateway) bot.features.queues.undelivered(thread.id, message.id, 'No agent is connected to this thread.')
      await message.reply({ content: formatError(bot.hubGateway ? missingSession : 'This thread has no session any more, so the message was not delivered. Send it in the project channel to start a new one.'), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
    }
    return
  }
  const author = { id: message.author.id, username: message.author.username }
  bot.mentions?.remember(author.id,author.username)
  if (bot.mentions) for (const user of message.mentions.users.values()) bot.mentions.remember(user.id,user.username)
  const reportError = async (error: Error) => {
    logger.error(`message ${message.id} failed`, error)
    if (thread) bot.features.queues.undelivered(thread.id, message.id, error.message)
    receipt(sessionId ?? null,'Could not submit the message to the agent.')
    await message.reply({ content: formatError(error.message), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
  }

  const attachments = [...message.attachments.values()]
  const voice = attachments.find((attachment) => isVoiceAttachment(attachmentLike(attachment)))
  const status = voice ? voiceStatus(message, statusMessage) : null
  // Until the voice message has a route, every failure can be retried.
  const routeError = async (error: Error) => {
    if (status) { await status.failed(error); receipt(sessionId ?? null,'Voice message could not be delivered.') }
    else await reportError(error)
  }
  const files = await saveAttachments({
    dataDir: bot.dataDir,
    messageId: message.id,
    attachments: attachments.filter((attachment) => attachment !== voice),
  })
  if (files instanceof Error) return routeError(files)
  const missing = files.filter((file) => file.missing).map((file) => file.name)
  if (missing.length > 0) {
    await message.reply({ content: formatError(`Could not download ${missing.join(', ')}. Sent your message without ${missing.length === 1 ? 'it' : 'them'}; attach ${missing.length === 1 ? 'it' : 'them'} again if needed.`), flags: NOTIFY_MESSAGE_FLAGS }).catch(() => undefined)
    if (!voice && !message.content.trim() && missing.length === files.length) return receipt(sessionId ?? null,'No attachments could be downloaded.')
  }
  // Fork (post-relay.ts): a reply to a post goes to the agent that posted it, not to this thread's agent.
  if (thread && !voice && (await routePostReply(bot, message, files))) return receipt(sessionId ?? null,'This reply was handled as a post, not a prompt for this thread.')
  const directory = sessionId && voice ? await workingDirectory(bot, { sessionId, projectDirectory: project.directory }) : project.directory
  if (directory instanceof Error) return routeError(directory)
  const spoken = voice && status
    ? await voiceRoute(bot, { message, attachment: voice, directory, inSession: Boolean(sessionId), onRetry: (text) => void status.retrying(text) })
    : null
  if (spoken instanceof Error) return routeError(spoken)
  const parsed = spoken?.route ?? parseTextMessage({ content: message.content }) ?? (files.length > 0 ? { kind: 'steer' as const, text: '' } : null)
  // Queue and fork need a session to wait for or fork from: only a thread honours them.
  const delivery = thread ? captured.delivery : undefined
  const route = parsed && delivery ? withDelivery(parsed, delivery) : parsed
  if (thread && delivery) bot.features.queues.chose(thread.id, message.id)
  await status?.clear()
  if (!route) return receipt(sessionId ?? null,'No text or file to send to the agent.')
  const input = { author, messageId: message.id, files, voiceNote: spoken?.voiceNote }
  // dispatch, startSession and startCoordinator log the prompt (logPrompt).
  // The transcription is not visible anywhere else.
  if (voice && (thread || coordinator) && route.kind !== 'shell' && route.kind !== 'command' && route.kind !== 'skill') {
    // A long transcript continues in more messages after the reply.
    for (const [index, payload] of echoPayloads(formatEcho({ username: author.username, text: route.text }), bot.textLimit).entries()) {
      const options = { ...payload, allowedMentions: { parse: [] }, flags: ('flags' in payload ? payload.flags : 0) | SILENT_MESSAGE_FLAGS }
      if (index === 0) await message.reply(options)
      else if (channel.isSendable()) await channel.send(options)
    }
  }

  // Coordinator: the channel is the conversation of one long session.
  if (coordinator && channel.type === ChannelType.GuildText) {
    // A spoken agent is for a new thread: the coordinator keeps its own agent and model.
    const result = route.kind === 'new-session' || (route.kind === 'steer' && route.agent)
      ? await startSession(bot, { ...input, channelId, directory: project.directory, route: { kind: 'steer', text: route.text, ...(route.agent && { agent: route.agent }) }, startMessageId: null })
      : bot.store.getState().roots[channel.id]
        ? await dispatch(bot, { ...input, conversation: channel, route })
        : await startCoordinator(bot, {
            channel,
            // Queue and btw need a session to wait for or fork from: the first input is a plain prompt.
            route: route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' || route.kind === 'steer' ? route : { kind: 'steer', text: route.text },
            ...input,
          })
    if (result instanceof Error) return reportError(result)
    receipt(result?.sessionId ?? sessionId ?? null)
    if (!result || result.threadId === channel.id) return
    const note = route.kind === 'btw' ? `Session forked! Continue in <#${result.threadId}>` : `Started a new session in <#${result.threadId}>`
    await message.reply({ content: asSubtext(note), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
    return
  }

  if (!thread) {
    // A channel message starts a session. Queue and btw need one to wait
    // for or fork from: here they are plain prompts.
    const first = route.kind === 'shell' || route.kind === 'command' || route.kind === 'skill' ? route : { ...route, kind: 'steer' as const }
    const started = await startSession(bot, {
      channelId,
      directory: project.directory,
      route: first,
      ...input,
      showInput: Boolean(voice),
    })
    if (started instanceof Error) return reportError(started)
    receipt(started.sessionId)
    return
  }

  const forking = delivery === 'fork' && route.kind === 'btw'
  if (forking) bot.features.queues.forking(thread.id, message.id)
  const result = await dispatch(bot, { ...input, conversation: thread, route })
  if (forking) bot.features.queues.forked(thread.id, message.id, result && !(result instanceof Error) ? result.threadId : null)
  if (result instanceof Error) return reportError(result)
  receipt(result?.sessionId ?? sessionId ?? null)
  if (!result) return
  const note =
    route.kind === 'btw' ? `Session forked! Continue in <#${result.threadId}>` : `Started a new session in <#${result.threadId}>`
  await message.reply({ content: asSubtext(note), allowedMentions: { repliedUser: false }, flags: SILENT_MESSAGE_FLAGS }).catch(() => undefined)
}

// A rename in the Discord UI posts a CHANNEL_NAME_CHANGE message with the new
// name as content (issue #258): the session title follows it, nothing is prompted.
async function handleThreadRename(bot: Bot, message: Message) {
  if (!message.inGuild() || !message.channel.isThread()) return
  const sessionId = bot.store.getState().roots[message.channel.id]
  if (!sessionId || !(await authorCanUseKimaki(bot, message))) return
  const title = message.content
  const renamed = await oc(bot, 'session.update', (client) => client.session.update({ sessionID: sessionId, title }))
  if (renamed instanceof Error) return logger.warn(`title of ${sessionId} from thread rename`, renamed)
  logger.log(`session ${sessionId} renamed to "${title}" by ${message.author.username}`)
}

export type Ingress = ReturnType<typeof createIngress>

// Messages of one channel are handled in arrival order: a text sent while a voice
// message is transcribed waits for it (voice-attachments.e2e.test.ts). A Retry click joins the same chain.
export function createIngress() {
  const deliveries = createDeliveries()
  const chains = new Map<string, Promise<void>>()

  // `message`: the person's message the task delivers; a failure is answered in the thread.
  function serialize({ bot, channelId, task, message, failed }: { bot: Bot; channelId: string; task: () => Promise<void>; message?: Message; failed?:()=>void }) {
    const tell = (text: string) => {
      failed?.()
      if (!message || message.author.bot) return
      if (message.channel.isThread()) bot.features.queues.undelivered(message.channelId, message.id, text)
      return message.reply({ content: formatError(text), flags: NOTIFY_MESSAGE_FLAGS }).then(() => undefined, () => undefined)
    }
    const previous = chains.get(channelId) ?? Promise.resolve()
    const next = previous.then(async () => {
      // gateway-proxy replays messages missed while offline right after READY,
      // often before the OpenCode connection and hydration are done.
      const ready = await bot.opencode.ready
      if (ready instanceof Error) {
        logger.warn(`ingress skipped, OpenCode not ready`, ready)
        return tell('OpenCode is not available, so this message was not delivered. Send it again in a minute.')
      }
      await task().catch((error: Error) => {
        logger.error(`ingress failed`, error)
        return tell(`This message was not delivered: ${error.message}`)
      })
    })
    chains.set(channelId, next)
    void next.then(() => {
      if (chains.get(channelId) === next) chains.delete(channelId)
    })
  }

  // A thread can be visible before its first prompt and binding are ready.
  function holdThread(bot: Bot, threadId: string) {
    const ready = Promise.withResolvers<void>()
    serialize({ bot, channelId: threadId, task: () => ready.promise })
    return { [Symbol.dispose]: () => ready.resolve() }
  }

  function register(bot: Bot) {
    // discord.js suppresses MessageCreate for an id already in its cache.
    // Reserve the channel's place from Raw, then use the normal hydrated message
    // if available. Replays with a saved outcome never need to fetch the message.
    const hydrated = new WeakMap<Capture,Message>()
    deliveries.watch(bot.discord,(channelId,id,captured)=>{
      if (!bot.hubGateway) return
      const failed = () => obligationReceipt(bot,captured.obligation,id,channelId)?.(null,'The bot could not process this message.')
      serialize({bot,channelId,failed,task:async()=>{
        const answer = obligationReceipt(bot,captured.obligation,id,channelId)
        if (!answer) return
        let message = hydrated.get(captured)
        if (!message) {
          const channel = await bot.discord.channels.fetch(channelId)
          if (!channel?.isTextBased()) return answer(null,'This channel is unavailable.')
          message = await channel.messages.fetch({message:id,force:true})
        }
        if (message.webhookId || message.author.bot || (message.type !== MessageType.Default && message.type !== MessageType.Reply)) return answer(null,'Only a person’s message can start an agent session.')
        await handleMessage(bot,{message,captured})
      }})
    })
    // A starter voice note lives in the project channel, not in its new thread. Its
    // copy is still keyed by the starter message's ID. Ignore unrelated channels.
    const hasMirrorSource = async (message: Pick<Message, 'id' | 'channelId' | 'attachments'>) => {
      if (!bot.peerDataDirs.length) return false
      const roots = bot.store.getState().roots
      if (roots[message.channelId] || roots[message.id]) return true
      if (!message.attachments.some((a) => isVoiceAttachment(attachmentLike(a)))) return false
      const project = await projectOf(bot, message.channelId)
      return !(project instanceof Error) && project?.channel_type === 'text'
    }
    bot.discord.on(Events.MessageCreate, (message) => {
      // Webhooks have no member to check. Own messages only matter as remote send envelopes.
      if (message.webhookId) return
      if (message.author.id === bot.discord.user?.id && !message.embeds[0]?.footer?.text.startsWith(REMOTE_SEND_PREFIX)) return
      if (message.type === MessageType.ChannelNameChange) return serialize({ bot, channelId: message.channelId, task: () => handleThreadRename(bot, message) })
      // Pins, joins, boosts and other system messages are never prompts.
      if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return
      const captured = deliveries.capture(message.id)
      if (captured.obligation && bot.hubGateway) { hydrated.set(captured,message); return }
      serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message, captured }), message })
    })
    // Deleting a queued Discord message removes it from the queue.
    bot.discord.on(Events.MessageDelete, (message) => {
      // Fork (mirror.ts): the other chat's copy of a prompt in a session thread goes too.
      if (bot.peerDataDirs.length) void hasMirrorSource(message).then((yes) => { if (yes) fanOutToPeers(bot, 'mirror.echo', { messageId: message.id, text: null }) })
      serialize({ bot, channelId: message.channelId, task: async () => {
        const item = queuedItemFor(bot, { threadId: message.channelId, messageId: message.id })
        if (!item) return
        const result = await cancelQueuedPrompt(bot, { threadId: message.channelId, inboxID: item.inboxID })
        if (result instanceof Error) logger.warn(`delete of queued ${message.id} failed`, result)
      } })
    })
    // Editing a queued message re-queues the new text at the end (spec 9.2.2
    // option A: the inbox has no API to change an item's text).
    bot.discord.on(Events.MessageUpdate, (old, message) => {
      if (message.author?.bot) return
      if (bot.peerDataDirs.length && typeof message.content === 'string' && old.content !== message.content) {
        const text = message.content
        void hasMirrorSource(message).then((yes) => { if (yes) fanOutToPeers(bot, 'mirror.echo', { messageId: message.id, text }) })
      }
      serialize({ bot, channelId: message.channelId, task: async () => {
        const full = message.partial ? await message.fetch().catch(() => null) : message
        if (!full?.guild) return
        const queued = queuedItemFor(bot, { threadId: full.channelId, messageId: full.id })
        if (!queued) return
        // A native voice note has empty Discord content. Pins and attachment refreshes are not transcript edits.
        if (queued.voiceNote && (!full.content.trim() || old.content === full.content || full.content === queued.voiceNote.transcript)) return
        if (!(await canUseKimaki(bot, { guild: full.guild, userId: full.author.id }))) return
        // The re-queued prompt must carry the message's attachments again.
        const files = await saveAttachments({ dataDir: bot.dataDir, messageId: full.id, attachments: [...full.attachments.values()].filter((a) => a.id !== queued.voiceNote?.attachment?.id) })
        if (files instanceof Error) {
          logger.error(`edit of ${full.id}`, files)
          return
        }
        // Read again: the item may have started while the files were saved.
        const item = queuedItemFor(bot, { threadId: full.channelId, messageId: full.id })
        if (!item) return
        const result = await requeueEdited(bot, { message: full, inboxID: item.inboxID, files, voiceNote: item.voiceNote })
        if (result instanceof Error) logger.warn(`edit of queued ${full.id} failed`, result)
      } })
    })
  }

  function retry(bot: Bot, { message, status }: { message: Message; status: Message }) {
    serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message, statusMessage: status }) })
  }

  // A message the hub's Retry sends again, with its original delivery choice.
  function redeliver(bot: Bot, message: Message) {
    const captured = {delivery:deliveries.of(message.id)}
    serialize({ bot, channelId: message.channelId, task: () => handleMessage(bot, { message,captured }), message })
  }

  return { register, retry, holdThread, redeliver }
}
