// Fork (Vocorum secrets vault, docs/secrets-vault.md on the hub): agents use a secret by name.
//
//   kimaki secret run NAME -- cmd ─▶ this bot ─▶ (no hub here: the peer hub bot) ─▶ POST /hub/secrets/use {name, thread}
//        ◀── values, env of that one command; its output masked ◀── both bots remember the value and mask it in
//            everything they send to Discord or the hub and in their logs (secret-mask.ts)
//
// Response bodies are never logged. Only the hub-side bot (hubGateway) talks to the hub.

import fs from 'node:fs'
import path from 'node:path'

import { oc, type Bot } from './bot.ts'
import { ConfigError } from './errors.ts'
import { createLogger } from './logger.ts'
import { rememberSecret } from './secret-mask.ts'

const logger = createLogger('SECRETS')

export const SECRETS_INSTRUCTION_KEY = 'kimaki-secrets'
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/
const NAMES_FRESH_MS = 5 * 60_000

async function callPeer<T>(bot: Bot, route: string, input: Record<string, unknown>): Promise<T | null> {
  for (const dir of bot.peerDataDirs) {
    const [token, port] = await Promise.all(['lock-token', 'lock-port'].map((file) => fs.promises.readFile(path.join(dir, file), 'utf8').catch(() => null)))
    if (!token || !port) continue
    const response = await fetch(`http://127.0.0.1:${port.trim()}/kimaki/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null)
    if (!response) continue
    const body = (await response.json().catch(() => null)) as { data?: T; error?: string } | null
    if (!response.ok) throw new ConfigError({ reason: body?.error ?? `the hub-side Kimaki answered ${response.status}` })
    if (body?.data !== undefined) return body.data
  }
  return null
}

function hubOf(bot: Bot): string | null {
  return bot.hubGateway
}

// Values of `names` for an agent in `threadId`. Each one is recorded on the hub as a use.
// `forwarded`: asked by the other bot of this machine; a bot without a hub then has no one else to ask.
export async function useSecrets(bot: Bot, { names, threadId, forwarded = false }: { names: readonly string[]; threadId: string; forwarded?: boolean }): Promise<Error | { values: Record<string, string> }> {
  const bad = names.find((name) => !SECRET_NAME.test(name))
  if (bad) return new ConfigError({ reason: `Not a secret name: ${bad}` })
  const hub = hubOf(bot)
  if (!hub) {
    const answer = forwarded ? null : await callPeer<{ values: Record<string, string> }>(bot, 'secret.use', { names, threadId, forwarded: true }).catch((error: Error) => error)
    if (answer instanceof Error) return answer
    if (!answer) return new ConfigError({ reason: 'No Vocorum hub on this machine: secrets come from the hub vault' })
    for (const [name, value] of Object.entries(answer.values)) rememberSecret(name, value)
    return answer
  }
  const values: Record<string, string> = {}
  for (const name of names) {
    const response = await fetch(`${hub}/hub/secrets/use`, {
      method: 'POST',
      headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, thread: threadId }),
      signal: AbortSignal.timeout(15_000),
    }).catch((error: Error) => error)
    if (response instanceof Error) return new ConfigError({ reason: `The hub did not answer for ${name}: ${response.message}` })
    const body = (await response.json().catch(() => null)) as { value?: unknown; error?: unknown; reason?: unknown; message?: unknown } | null
    if (!response.ok || typeof body?.value !== 'string') {
      // The hub's plain reason, never the body as a whole.
      const reason = [body?.reason, body?.error, body?.message].find((part): part is string => typeof part === 'string' && part.length < 300)
      logger.warn(`secret ${name} for thread ${threadId}: hub answered ${response.status}`)
      return new ConfigError({ reason: `Secret ${name} is not available in this thread${reason ? `: ${reason}` : ` (hub answered ${response.status})`}` })
    }
    values[name] = body.value
    rememberSecret(name, body.value)
  }
  logger.log(`secret(s) ${names.join(', ')} used in thread ${threadId}`)
  // The other chat's Kimaki posts copies of this session too: it masks the same values.
  void callPeer(bot, 'secret.remember', { values }).catch(() => undefined)
  return { values }
}

const namesCache = new Map<string, { at: number; names: string[] }>()

// Names an agent in `threadId` may use; [] without a hub or when it does not answer.
export async function secretNames(bot: Bot, threadId: string, { forwarded = false }: { forwarded?: boolean } = {}): Promise<string[]> {
  const cached = namesCache.get(threadId)
  if (cached && Date.now() - cached.at < NAMES_FRESH_MS) return cached.names
  const hub = hubOf(bot)
  const names = hub
    ? await fetch(`${hub}/hub/secrets?thread=${encodeURIComponent(threadId)}`, { headers: { authorization: `Bot ${bot.token}` }, signal: AbortSignal.timeout(10_000) })
      .then(async (response) => (response.ok ? ((await response.json()) as { names?: unknown }).names : null))
      .catch(() => null)
    : forwarded ? [] : await callPeer<{ names: string[] }>(bot, 'secret.names', { threadId, forwarded: true }).then((data) => data?.names ?? null).catch(() => null)
  if (!Array.isArray(names)) return cached?.names ?? []
  const valid = names.filter((name): name is string => typeof name === 'string' && SECRET_NAME.test(name)).sort()
  namesCache.set(threadId, { at: Date.now(), names: valid })
  return valid
}

export function secretsInstructions(names: readonly string[]): string {
  return [
    `Secrets from the Vocorum vault this thread may use: ${names.join(', ')}.`,
    'Use them only with `kimaki secret run NAME [NAME...] -- <command>`: that one command gets each as an environment',
    'variable of the same name, and its output shows `[secret: NAME]` in place of a value. Never ask the person for a',
    "secret's value, never print, echo or write one to a file, and never pass one on a command line. If a secret you",
    'need is not listed, ask the person to add it in Vocorum, Settings, Secrets.',
  ].join('\n')
}

// The instruction entry follows the thread's names: written when they change, removed when there are none.
const written = new WeakMap<Bot, Map<string, string>>()
export async function syncSecretInstructions(bot: Bot, { sessionId, threadId }: { sessionId: string; threadId: string }): Promise<void> {
  if (!bot.hubGateway && bot.peerDataDirs.length === 0) return
  const names = await secretNames(bot, threadId)
  const value = names.length > 0 ? secretsInstructions(names) : ''
  const seen = written.get(bot) ?? new Map<string, string>()
  written.set(bot, seen)
  if (seen.get(sessionId) === value) return
  if (!seen.has(sessionId) && value === '') {
    seen.set(sessionId, '')
    const listed = await oc(bot, 'instructions.entry.list', (client) => client.session.instructions.entry.list({ sessionID: sessionId }))
    if (listed instanceof Error || !listed.some((entry) => entry.key === SECRETS_INSTRUCTION_KEY)) return
  }
  const result = value
    ? await oc(bot, 'instructions.entry.put', (client) => client.session.instructions.entry.put({ sessionID: sessionId, key: SECRETS_INSTRUCTION_KEY, value }))
    : await oc(bot, 'instructions.entry.remove', (client) => client.session.instructions.entry.remove({ sessionID: sessionId, key: SECRETS_INSTRUCTION_KEY }))
  if (result instanceof Error) return logger.warn(`secrets entry of ${sessionId}`, result)
  seen.set(sessionId, value)
}
