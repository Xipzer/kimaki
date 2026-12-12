// Bot wiring. Order: lock port (bound by the caller) -> SQLite (migrate) -> OpenCode service and
// Discord login in parallel. Returns a handle so tests can drive the bot
// in-process and stop it cleanly.

import net from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js'
import * as errore from 'errore'
import { Agent } from 'undici'

import { createAgentUi } from './agent-ui.ts'
import type { Analytics } from './analytics.ts'
import { HUB_TEXT_LIMIT, oc, type Bot, type WarmupTimers } from './bot.ts'
import type { PromptSection } from './builtin-skills.ts'
import { registerChannelSort, SORT_CHANNELS_DELAY_MS } from './channel-sort.ts'
import { openDb } from './db.ts'
import { createEffectsRunner } from './effects.ts'
import { DiscordError } from './errors.ts'
import { createEventLoop, type RunEnded } from './event-loop.ts'
import { createIngress } from './ingress.ts'
import { runLockRoute } from './lock-routes.ts'
import { installShim, type LockServer } from './lock-server.ts'
import { hubBaseUrl, syncHubIcons } from './hub-icons.ts'
import { adoptPeerSession, mirrorPrompt, syncPeerChannels, watchHubStatus, watchPeerRoutines, watchRenames } from './mirror.ts'
import type { ThreadEvent } from './thread-reducer.ts'
import { createLogger } from './logger.ts'
import { createCoordinatorNotes } from './coordinator.ts'
import { installPluginShim, watchOpencode, type OpencodeEndpoint } from './opencode-server.ts'
import { countUserProjects, defaultMachineName } from './project.ts'
import { retryRefused } from './refused-retry.ts'
import { recoverQueue } from './queue-plan.ts'
import { loadPeerBindings } from './peer-bindings.ts'
import { closeJournal } from './delivery-store.ts'
import { hubSender } from './hub-sender.ts'
import { createOutbox } from './hub-outbox.ts'
import { mentionLinks } from './mention-links.ts'
import { createScheduler, systemClock, type Clock } from './scheduler.ts'
import { createEventRecorder, syncSessionTranscript } from './session-events.ts'
import { confirmsWorkspace } from './workspace-steps.ts'
import { createWorkspaceBoards } from './workspace-board.ts'
import { createWorkspaceItems } from './workspace-items.ts'
import { createQueueMerge } from './queue-merge.ts'
import { createJobs } from './jobs.ts'
import { createSiteRelay } from './workspace-relay.ts'
import { createTerminal } from './terminal.ts'
import { createMachineStatus } from './machine-status.ts'
import { createHubQueues } from './hub-queues.ts'
import { createHubLive } from './hub-live.ts'
import { startLoginKeepalive } from './login-keepalive.ts'
import { installDnsCache } from './dns-cache.ts'
import { maskBody, maskOutgoingFetch } from './secret-mask.ts'
import { copyAllowed, pullCopySettings, startCopySettings } from './discord-copy.ts'
import { startAccountUsage } from './account-usage.ts'

// A far safety bound for one message on a Vocorum hub (it has no limit of its own).
import { channelDefaults, createPluginWait, refreshCliContext } from './sessions.ts'
import { createInteractionRegistry, registerSlashCommands } from './slash-commands.ts'
import { createSleepLock } from './sleeps.ts'
import { createBotStore } from './store.ts'
import type { TranscriptionBaseUrls } from './voice.ts'
import { createVoiceCalls, type RealtimeBaseUrls } from './voice-call.ts'

const logger = createLogger('MAIN')
// The close handshake takes ~120ms to Discord and to gateway-proxy.
const DISCORD_CLOSE_WAIT_MS = 500

export type StartBotOptions = {
  dataDir: string
  token: string
  // Credentials.appId; must have a bot_tokens row.
  appId: string
  // --machine-name. Default: defaultMachineName().
  machine?: string
  // Bound by the caller before migration and onboarding; startBot owns it from here.
  lock: LockServer
  // discord.js REST `api` URL: gateway-proxy in gateway mode, the digital twin
  // in tests. The WebSocket URL comes from GET /gateway/bot on that host.
  discordRestUrl?: string | null
  // Registration file of the OpenCode service. Defaults to the XDG state dir.
  opencodeServiceFile?: string
  // Start the service with Service.ensure() when none is running.
  ensureOpencode: boolean
  // Global OpenCode config dir that gets plugins/kimaki/ (opencodeConfigDir()).
  // Required, so no caller writes into the user's real config by accident.
  opencodeConfigDir: string
  // OpenCode's SQLite file (opencodeDbFile()): voice transcription reads the ChatGPT credential from it.
  // Required, so tests never read the developer's real credentials.
  opencodeDbFile: string
  // Command that runs this Kimaki install, for the <dataDir>/bin/kimaki shim agents call.
  // No --data-dir: the shim sets KIMAKI_DATA_DIR, and not every command takes the flag.
  kimakiArgv: readonly string[]
  // Product analytics sink (createAnalytics or disabledAnalytics).
  analytics: Analytics
  // Voice transcription API base URLs; tests point Gemini at a local fake.
  transcriptionBaseUrls?: TranscriptionBaseUrls
  // Voice call WebSocket URLs; tests point OpenAI at a local fake.
  realtimeBaseUrls?: RealtimeBaseUrls
  // The scheduler's only source of time. Tests pass a manual clock.
  clock?: Clock
  // How often due tasks and wakes run; null: never (tests call scheduler.runDueTasks).
  schedulerIntervalMs?: number | null
  autoWorktrees?: boolean
  allowAllUsers?: boolean
  // Built-in skill ids denied in new sessions (builtin-skills.ts).
  disabledSkills?: readonly string[]
  // Static instruction parts left out of new sessions (system-prompt.ts).
  disabledPrompt?: readonly PromptSection[]
  // `--coordinator`: coordinator mode for channels without a /toggle-coordinator choice (ingress.ts). Default: on.
  coordinator?: boolean
  // Default: the plugin's prompt cache warmup windows (plugin/coordinator.ts). Tests pass short ones.
  warmupTimers?: WarmupTimers
  // `--sort-channels`: latest used channels first in this machine's category (channel-sort.ts). Default: off.
  sortChannels?: boolean
  // Default SORT_CHANNELS_DELAY_MS. Tests pass a short one.
  sortChannelsDelayMs?: number
  // Fork: connected to a Vocorum hub, upload this machine's Discord bot avatar and server icon
  // from the Discord bot in these data dirs (hub-icons.ts). The CLI passes them; tests never do.
  hubIconDataDirs?: readonly string[]
  // Fork (mirror.ts): this side's name ("Discord", "Vocorum") and the data dirs of the
  // other Kimaki processes on this machine that serve the same sessions.
  home?: string | null
  peerDataDirs?: readonly string[]
}

export type BotHandle = Bot & {
  lock: LockServer
  // Tests drive scheduling with a manual clock and call this themselves.
  scheduler: { runDueTasks: () => Promise<void> }
  stop: () => Promise<void>
}

async function loginDiscord({ discord, token }: { discord: Client; token: string }): Promise<DiscordError | void> {
  const ready = new Promise<void>((resolve) => discord.once(Events.ClientReady, () => resolve()))
  const login = await discord.login(token).catch((e) => new DiscordError({ operation: 'login', cause: e }))
  if (login instanceof Error) return login
  await ready
}

export async function startBot(options: StartBotOptions): Promise<Error | BotHandle> {
  // Each resource registers its cleanup when acquired; disposal runs in reverse
  // (commands and scheduler first, the db and the lock port last). A startup
  // failure disposes it on return; a started bot moves it into stop().
  // Fork (dns-cache.ts): a stalled resolver must not cut the bot off from Discord.
  installDnsCache({ log: (line) => logger.warn(line) })
  maskOutgoingFetch()
  // Fork: on a lossy link a handshake can take over a second (a lost SYN is resent after 1 s). Node gave each
  // of Discord's five addresses 250 ms, dropped every slow handshake and timed out with all of them tried.
  net.setDefaultAutoSelectFamilyAttemptTimeout(2_500)
  await using cleanup = new errore.AsyncDisposableStack()
  const lock = options.lock
  cleanup.defer(() => lock.close())

  const opened = await openDb({ dataDir: options.dataDir, migrate: true })
  if (opened instanceof Error) return opened
  cleanup.defer(() => opened.close())
  const db = opened.db

  const privateGateway = hubBaseUrl({ restUrl: options.discordRestUrl, token: options.token })
  const mentions = options.peerDataDirs?.length ? mentionLinks(options.dataDir,options.peerDataDirs,!!privateGateway,(id):boolean=>discord.users.cache.has(id)) : undefined
  const outbox = privateGateway ? createOutbox(options, privateGateway, options.token, mentions) : undefined
  cleanup.defer(() => { hubSender(options).stop(); closeJournal(options) })
  const transport = retryRefused()
  const discord: Client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
    partials: [Partials.Channel, Partials.Message, Partials.User, Partials.ThreadMember],
    rest: {
      // discord.js retries a 429 until it passes. Command creates fail fast instead
      // (slash-commands.ts retries later): a full daily create budget would block them for hours.
      rejectOnRateLimit: (data) => data.method.toUpperCase() === 'POST' && data.route.endsWith('/commands'),
      // Fork (refused-retry.ts): writes made while the hub restarts arrive late instead of never.
      // Fork (secret-mask.ts): vault values never reach Discord or the hub.
      makeRequest: ((make) => (url: string, init: Parameters<typeof make>[1]) => {
        const body = maskBody(init.body)
        const translate = !outbox && mentions && /\/channels\/\d+\/messages(?:\/\d+)?(?:\?.*)?$/.test(url)
        return make(url, { ...init, body: translate ? mentions.body(body) : body })
      })(outbox?.wrap(transport) ?? transport),
      // Fork: keep connections to Discord open between requests (undici closes them after 4 s idle), so typing,
      // sends and edits reuse one instead of a new handshake (and a new Windows NAT port on WSL) each time.
      agent: new Agent({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 300_000, connect: { timeout: 20_000 } }),
      ...(options.discordRestUrl && { api: options.discordRestUrl, version: '10' }),
    },
  })
  // TODO: drop this once @discordjs/rest can keep its token on 401. handleErrors()
  // calls setToken(null) on any 401, and every later request fails with "Expected
  // token to be set" until a restart. One transient 401 (gateway-proxy restarting
  // with an empty client registry) must not kill the bot. Only Client.destroy()
  // may clear it: it sets client.token to null first.
  // https://github.com/discordjs/discord.js/blob/main/packages/rest/src/lib/handlers/Shared.ts
  const setToken = discord.rest.setToken.bind(discord.rest)
  discord.rest.setToken = (token) => {
    // Typed string, but handleErrors() and destroy() pass null.
    if (!token && discord.token !== null) {
      logger.warn('Discord REST answered 401; keeping the bot token for the next request')
      return discord.rest
    }
    return setToken(token)
  }
  // Gateway lifecycle, to debug reconnects that break voice joins or event delivery.
  discord.on(Events.ShardDisconnect, (event, id) => logger.warn(`gateway shard ${id} disconnected with code ${event.code}`))
  discord.on(Events.ShardReconnecting, (id) => logger.warn(`gateway shard ${id} reconnecting`))
  discord.on(Events.ShardResume, (id, replayed) => logger.info(`gateway shard ${id} resumed, ${replayed} events replayed`))
  discord.on(Events.ShardReady, (id) => logger.info(`gateway shard ${id} ready`))
  discord.on(Events.ShardError, (error, id) => logger.warn(`gateway shard ${id} error`, error))
  // TODO: await destroy() fully once gateway-proxy uses Fly's `tls` handler. Fly's `http`
  // handler closes a WebSocket's client TCP ~5s after the proxy closed it, and destroy()
  // waits for that TCP close, so Ctrl+C took 5s. The close frames are exchanged by then.
  cleanup.defer(() => Promise.race([discord.destroy(), sleep(DISCORD_CLOSE_WAIT_MS, undefined, { ref: false })]))
  cleanup.defer(() => options.analytics.flush())
  const store = createBotStore()
  if (outbox) {
    discord.on(Events.ShardReady, () => hubSender(options).wake())
    discord.on(Events.ShardResume, () => hubSender(options).wake())
  }
  const workspace = !!privateGateway && await confirmsWorkspace(privateGateway, options.token)
  const recorder = createEventRecorder({ dataDir: options.dataDir, workspace })
  cleanup.defer(() => recorder.close())
  // Fork (mirror.ts): on a Vocorum hub with a peer, prompts typed on Discord show as the person's own messages.
  const hubUrl = (options.peerDataDirs?.length ?? 0) > 0 ? privateGateway : null
  // Fork (discord-copy.ts): set once the bot exists.
  const copyGate = { allowed: (_threadId: string) => true }
  const effects = createEffectsRunner({
    discord,
    allowed: (threadId) => copyGate.allowed(threadId),
    stopRun: async (sessionId) => {
      const result = await oc({ opencode }, 'session.interrupt', (client) => client.session.interrupt({ sessionID: sessionId, resume: false }))
      if (result instanceof Error) return result
    },
    // Fork: a Vocorum hub takes messages of any length, so replies are not split for Discord there.
    ...(workspace && { textLimit: HUB_TEXT_LIMIT }),
    ...(hubUrl && { mirrorPrompt: mirrorPrompt({ hubUrl, token: options.token, peerDataDirs: options.peerDataDirs ?? [], outbox }) }),
    // Viewed effects come from OpenCode events, so `opencode` below is always set by then.
    markViewed: async ({ sessionId, idle }) => {
      const result = await oc({ opencode }, 'mark session viewed', (client) => client.session.view({ sessionID: sessionId, idle }))
      if (result instanceof Error) return result
    },
    footerDefaults: (channelId) => channelDefaults({ db, opencode }, channelId),
    footerModelLimit: async ({ directory, model, signal }) => {
      const catalog = await oc({ opencode }, 'model.list', (client) => client.model.list({ location: { directory } }, { signal }))
      if (catalog instanceof Error) return catalog
      return catalog.data.find((candidate) => candidate.providerID === model.providerID && candidate.id === model.id)?.limit.context ?? null
    },
  })
  cleanup.defer(() => effects.stop())
  const voiceCalls = createVoiceCalls({ opencodeConfigDir: options.opencodeConfigDir })
  const onTranscriptDue = (sessionId: string) => {
    void oc({ opencode }, 'sync transcript', (client) => syncSessionTranscript({ client, dataDir: options.dataDir, sessionId })).then((result) => {
      if (result instanceof Error) logger.warn(`transcript of ${sessionId} not synced`, result)
    })
  }
  const coordinatorNotes = createCoordinatorNotes()
  const onRunEnded = (run: RunEnded) => {
    voiceCalls.runEnded(run)
    coordinatorNotes.runEnded(run)
  }
  // Set once the bot exists: adopting a peer's session needs it (mirror.ts).
  const mirror: { adopt: ((sessionId: string, held: readonly ThreadEvent[]) => Promise<string | null>) | null; ready: Promise<void>; markReady: () => void } = {
    adopt: null,
    ready: Promise.resolve(),
    markReady: () => undefined,
  }
  mirror.ready = new Promise((resolve) => (mirror.markReady = resolve))
  const eventLoop = createEventLoop({
    store, db, discord, effects, recorder, analytics: options.analytics, onRunEnded, onTranscriptDue,
    home: options.home ?? null,
    // Waits until the hub side has the peer's project channels (syncPeerChannels).
    adopt: async (sessionId, held) => {
      await mirror.ready
      return mirror.adopt ? mirror.adopt(sessionId, held) : null
    },
  })
  const loaded = await eventLoop.load()
  if (loaded instanceof Error) return loaded
  // Before the service is used, so a service started by ensure() loads it at once.
  const plugin = await installPluginShim({ configDir: options.opencodeConfigDir })
  if (plugin instanceof Error) return plugin
  const opencode = watchOpencode({
    serviceFile: options.opencodeServiceFile,
    ensure: options.ensureOpencode,
    onConnect: eventLoop.onConnect,
    onEvent: eventLoop.onEvent,
    onDisconnect: eventLoop.onDisconnect,
  })
  cleanup.defer(() => opencode.stop())
  const shim = await installShim({ dataDir: options.dataDir, argv: options.kimakiArgv })
  if (shim instanceof Error) return shim
  // The features that non-interaction code reaches through bot.features.
  const agentUi = createAgentUi({ store, eventLoop, opencode, dataDir: options.dataDir })
  cleanup.defer(() => agentUi.stop())
  const ingress = createIngress()
  const boards = createWorkspaceBoards({ pin: !workspace })
  const bot: Bot = {
    discord,
    db,
    store,
    opencode,
    eventLoop,
    effects,
    analytics: options.analytics,
    clock: options.clock ?? systemClock,
    dataDir: options.dataDir,
    lockPort: lock.port,
    supervised: lock.supervised,
    token: options.token,
    appId: options.appId,
    machine: options.machine ?? defaultMachineName(),
    opencodeDbFile: options.opencodeDbFile,
    transcriptionBaseUrls: options.transcriptionBaseUrls ?? {},
    realtimeBaseUrls: options.realtimeBaseUrls ?? {},
    autoWorktrees: options.autoWorktrees ?? false,
    allowAllUsers: options.allowAllUsers ?? false,
    disabledSkills: options.disabledSkills ?? [],
    disabledPrompt: options.disabledPrompt ?? [],
    coordinatorDefault: options.coordinator ?? true,
    warmupTimers: options.warmupTimers ?? null,
    home: options.home ?? null,
    peerDataDirs: (options.peerDataDirs ?? []).map((dir) => path.resolve(dir)),
    hubUrl,
    ...(workspace && { textLimit: HUB_TEXT_LIMIT }),
    hubGateway: privateGateway,
    outbox,
    mentions,
    // Fork (hub-queues.ts): queues and sleeps reported to a Vocorum hub.
    features: { withSleepLock: createSleepLock(), waitForPlugin: createPluginWait({ opencode }), agentUi, voiceCalls, coordinatorNotes, ingress, boards, items: createWorkspaceItems(), queueMerge: createQueueMerge(), jobs: createJobs(), siteRelay: createSiteRelay(), terminal: createTerminal(), machineStatus: createMachineStatus(), queues: createHubQueues({ hubUrl: privateGateway }), live: createHubLive({ hubUrl: privateGateway }) },
  }
  if (bot.peerDataDirs.length > 0) mirror.adopt = (sessionId, held) => adoptPeerSession(bot, { sessionId, held })
  const scheduler = createScheduler({
    bot,
    intervalMs: options.schedulerIntervalMs === undefined ? 5_000 : options.schedulerIntervalMs,
  })
  loadPeerBindings(bot)
  cleanup.defer(() => scheduler.stop())
  // The lock server only passes /kimaki/* paths.
  lock.handle((route, input, signal) => runLockRoute(bot, { route: route.slice('/kimaki/'.length), input, signal }))
  // Before login: gateway-proxy replays missed messages right after READY.
  ingress.register(bot)
  const stopLogins = startLoginKeepalive(bot)
  // Fork (mirror.ts): a rename on Discord reaches the hub.
  const stopRenames = watchRenames(bot)
  copyGate.allowed = (threadId) => copyAllowed(bot, threadId)
  cleanup.defer(startCopySettings(bot))
  void pullCopySettings(bot)
  cleanup.defer(async () => stopRenames())
  // Fork (account-usage.ts): what each login and key has left, for the hub's Usage page.
  const stopUsage = startAccountUsage(bot)
  cleanup.defer(async () => stopUsage())
  // Fork (login-keepalive.ts): saved provider logins are renewed in the background.
  cleanup.defer(async () => stopLogins())
  const stopLive = bot.features.live.start(bot)
  cleanup.defer(async () => stopLive())
  const stopQueues = bot.features.queues.start(bot)
  cleanup.defer(async () => stopQueues())
  voiceCalls.register(bot)
  coordinatorNotes.register(bot)
  if (options.sortChannels) {
    const stopSort = registerChannelSort(bot, { delayMs: options.sortChannelsDelayMs ?? SORT_CHANNELS_DELAY_MS })
    cleanup.defer(stopSort)
  }
  // Before discord.destroy() (registered earlier, so disposed later): leaving voice needs the gateway.
  cleanup.defer(() => voiceCalls.stop(bot))

  // Resolves with the first fatal error, or null when both sides are ready.
  // Not Promise.all: a failed side must not wait for the other (Discord login
  // or OpenCode retries can take long), and the other side's "stopped" error
  // would hide the real cause.
  const failure = await new Promise<Error | null>((resolve) => {
    const pending = { count: 2 }
    const settle = (result: Error | OpencodeEndpoint | void) => {
      if (result instanceof Error) {
        resolve(result)
        return
      }
      pending.count--
      if (pending.count === 0) resolve(null)
    }
    void opencode.ready.then(settle)
    void loginDiscord({ discord, token: options.token }).then(settle)
  })
  if (failure) return failure
  const refreshed = await refreshCliContext(bot)
  if (refreshed instanceof Error) return refreshed
  const commands = registerSlashCommands(bot, createInteractionRegistry(), { globalDirectory: options.opencodeConfigDir })
  cleanup.defer(() => commands.stop())
  // Awaited so the handle is only returned once every guild has its commands.
  await commands.registerAll()
  // After Discord and OpenCode are ready: a due task needs both.
  const scheduling = await scheduler.start()
  if (scheduling instanceof Error) return scheduling
  logger.info(`bot ready as ${discord.user?.tag} in ${discord.guilds.cache.size} server(s)`)
  const iconHub = options.hubIconDataDirs && hubBaseUrl({ restUrl: options.discordRestUrl, token: options.token })
  if (iconHub && options.hubIconDataDirs) void syncHubIcons({ hubUrl: iconHub, hubToken: options.token, dataDirs: options.hubIconDataDirs })
  // Before the first event can need a project channel the peer has.
  if (bot.hubUrl) await syncPeerChannels(bot)
  mirror.markReady()
  cleanup.defer(await boards.start(bot))
  cleanup.defer(bot.features.items.start(bot))
  cleanup.defer(bot.features.jobs.start(bot))
  cleanup.defer(() => { hubSender(bot).stop(); closeJournal(bot) })
  recoverQueue(bot)
  cleanup.defer(bot.features.queueMerge.start(bot))
  cleanup.defer(bot.features.siteRelay.start(bot))
  cleanup.defer(bot.features.terminal.start(bot, { onSwitch: () => bot.features.queues.rehello() }))
  cleanup.defer(bot.features.machineStatus.start(bot))
  const stopRoutines = watchPeerRoutines(bot)
  cleanup.defer(stopRoutines)
  const stopStatus = watchHubStatus(bot)
  cleanup.defer(stopStatus)
  const projects = await countUserProjects({ db, dataDir: options.dataDir })
  if (projects instanceof Error) logger.warn(projects)
  options.analytics.track('bot_started', {
    guild_count: discord.guilds.cache.size,
    ...(!(projects instanceof Error) && { user_project_count: projects }),
  })
  const resources = cleanup.move()
  let stopping: Promise<void> | undefined
  return { ...bot, lock, scheduler: { runDueTasks: scheduler.runDueTasks }, stop: () => (stopping ??= resources.disposeAsync()) }
}
