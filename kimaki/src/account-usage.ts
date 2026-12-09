// Fork: what each saved login and API key of this machine has left, for the hub's Usage page.
//
//   every 5 min, and at once when a state changes (never more than once a minute):
//     credential.list ─▶ per login: the provider's own profile and usage answers (no tokens spent)
//                     ─▶ per key: its name and last 4 (no provider tells a key's balance); an
//                        Anthropic key is asked to count tokens, which is free and is refused
//                        when the key has no credit
//     fallback blocks ─▶ limited / out of credit, until when (only where the rotation plugin runs)
//     ─▶ PUT /hub/usage/plans {accounts: [...]}   (Vocorum docs/plan-usage.md; the hub gives it to the owner only)
//
// Tokens are read here to ask the providers and never leave this process: a row holds a label, an
// email, numbers and times.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { oc, type Bot } from './bot.ts'
import { createLogger } from './logger.ts'
import { createKeySpend } from './key-spend.ts'
import { loginState } from './login-keepalive.ts'

const logger = createLogger('USAGE')

export type UsageWindow = { name: string; used: number; resets_at: string | null }
export type AccountUsage = {
  id: string
  kind: 'login' | 'key'
  provider: string
  label: string
  account?: string
  plan?: string
  active: boolean
  state: 'ok' | 'limited' | 'no_credit' | 'needs_login' | 'unreachable'
  until?: string
  // The one model a limit covers, and the limit's name (seven_day, five_hour, ...).
  model?: string
  limit?: string
  windows?: UsageWindow[]
  balance?: { amount: number; currency: string }
  extra?: { enabled: boolean; used: number | null; limit: number | null }
  // An API key's spend in US dollars, counted from the runs (key-spend.ts).
  spend?: { today: number; month: number }
  // Threads of this machine on this account: those whose last model is this provider's, and whether a run is going.
  threads?: Array<{ id: string; working: boolean }>
  // Kept out of the report: what a stable id is made from.
  fingerprint: string
  // The last time the rotation found it limited or out of credit, kept from when this reporting began.
  last_limited?: { at: string; until?: string; model?: string; limit?: string }
  checked_at: string
}

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const fraction = (percent: number) => Math.min(1, Math.max(0, Math.round(percent * 10) / 1000))

// Anthropic's usage answer: one entry per window that applies to the login, null for the others.
export function claudeWindows(usage: unknown): { windows: UsageWindow[]; extra?: AccountUsage['extra'] } {
  if (!isRecord(usage)) return { windows: [] }
  const windows = Object.entries(usage).flatMap(([name, value]): UsageWindow[] => {
    const used = isRecord(value) ? (number(value['utilization_precise']) ?? number(value['utilization'])) : undefined
    if (!isRecord(value) || used === undefined || name === 'extra_usage') return []
    return [{ name, used: fraction(used), resets_at: text(value['resets_at']) ? new Date(String(value['resets_at'])).toISOString() : null }]
  })
  const extra = isRecord(usage['extra_usage']) ? usage['extra_usage'] : null
  return { windows, ...(extra && typeof extra['is_enabled'] === 'boolean' && { extra: { enabled: extra['is_enabled'], used: number(extra['used_credits']) ?? null, limit: number(extra['monthly_limit']) ?? null } }) }
}

export function claudePlan(profile: unknown): { plan?: string; account?: string } {
  const organization = isRecord(profile) && isRecord(profile['organization']) ? profile['organization'] : {}
  const account = isRecord(profile) && isRecord(profile['account']) ? profile['account'] : {}
  const type = text(organization['organization_type'])
  const plan = text(organization['plan_display_name']) ?? (type === 'claude_max' ? 'Claude Max' : type === 'claude_pro' ? 'Claude Pro' : type)
  return { ...(plan && { plan }), ...(text(account['email']) && { account: text(account['email'])! }) }
}

// ChatGPT sign-in: the usage answer of its coding plan. A window is named by its length.
export function chatgptUsage(usage: unknown): Pick<AccountUsage, 'plan' | 'account' | 'windows' | 'balance'> & { limited: boolean } {
  if (!isRecord(usage)) return { limited: false }
  const limits = isRecord(usage['rate_limit']) ? usage['rate_limit'] : {}
  const windows = [limits['primary_window'], limits['secondary_window']].flatMap((value): UsageWindow[] => {
    const used = isRecord(value) ? number(value['used_percent']) : undefined
    if (!isRecord(value) || used === undefined) return []
    const seconds = number(value['limit_window_seconds']) ?? 0
    const name = seconds === 604_800 ? 'seven_day' : seconds === 18_000 ? 'five_hour' : seconds ? `${Math.round(seconds / 3600)}_hour` : 'window'
    const reset = number(value['reset_at'])
    return [{ name, used: fraction(used), resets_at: reset ? new Date(reset * 1000).toISOString() : null }]
  })
  const credits = isRecord(usage['credits']) ? usage['credits'] : {}
  const amount = credits['has_credits'] === true ? Number(credits['balance']) : NaN
  const plan = text(usage['plan_type'])
  return {
    ...(plan && { plan: `ChatGPT ${plan.charAt(0).toUpperCase()}${plan.slice(1)}` }),
    ...(text(usage['email']) && { account: text(usage['email'])! }),
    ...(windows.length > 0 && { windows }),
    ...(Number.isFinite(amount) && { balance: { amount, currency: 'credits' } }),
    limited: limits['limit_reached'] === true,
  }
}

export type Block = { credentialID: string; modelID: string; until: number; reason: string; claim?: string }

// What the rotation plugin knows about an account: the block that ends last decides, a whole-account
// block before one model's. `credit`: the block came from a key with no credit left.
export function blockState({ blocks, credentialID, kind, now }: { blocks: readonly Block[]; credentialID: string; kind: AccountUsage['kind']; now: number }): Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'> | null {
  const mine = blocks.filter((block) => block.credentialID === credentialID && block.until > now)
  const pick = [...mine].sort((a, b) => Number(b.modelID === '*') - Number(a.modelID === '*') || b.until - a.until)[0]
  if (!pick) return null
  const until = new Date(pick.until).toISOString()
  if (pick.reason === 'auth') return { state: 'needs_login', until }
  if (kind === 'key' && pick.reason === 'quota') return { state: 'no_credit', until }
  return { state: 'limited', until, ...(pick.modelID !== '*' && { model: pick.modelID }), ...(pick.claim && { limit: pick.claim }) }
}

// Threads on a provider: a run going on it now, or its last run was on it. They use that provider's active account.
export function providerThreads(threads: Readonly<Record<string, { turn: { model: { providerID: string } | null } | null; recentModels?: readonly string[] }>>, provider: string): Array<{ id: string; working: boolean }> {
  return Object.entries(threads)
    .flatMap(([id, view]) => {
      if (view.turn?.model) return view.turn.model.providerID === provider ? [{ id, working: true }] : []
      return view.recentModels?.[0]?.startsWith(`${provider}/`) ? [{ id, working: view.turn !== null }] : []
    })
    .sort((a, b) => a.id.localeCompare(b.id))
}

// --- The hub's wire format (Vocorum docs/plan-usage.md).

const PROVIDER_NAMES: Record<string, { plan: string; key: string; prefix: string }> = {
  anthropic: { plan: 'Claude', key: 'Anthropic', prefix: 'claude' },
  openai: { plan: 'ChatGPT', key: 'OpenAI', prefix: 'chatgpt' },
}
const HOUR = 3_600_000
const WINDOWS: Record<string, { label: string; window: number }> = {
  five_hour: { label: '5-hour limit', window: 5 * HOUR },
  seven_day: { label: 'Weekly limit', window: 168 * HOUR },
  seven_day_opus: { label: 'Weekly limit, Opus', window: 168 * HOUR },
  seven_day_sonnet: { label: 'Weekly limit, Sonnet', window: 168 * HOUR },
}
const STATUS: Record<AccountUsage['state'], string> = { ok: 'ok', limited: 'limited', no_credit: 'credit', needs_login: 'login', unreachable: 'unreachable' }
const ms = (iso: string | undefined | null) => (iso ? Date.parse(iso) : undefined)
const defined = <T extends Record<string, unknown>>(value: T): Partial<T> => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>

// The same on every machine that holds the account, and never the secret: a login is its email,
// a key (or a login with no email yet) a short digest. The hub refuses a long unbroken run.
export function accountId(row: Pick<AccountUsage, 'provider' | 'kind' | 'account' | 'fingerprint'>): string {
  const prefix = PROVIDER_NAMES[row.provider]?.prefix ?? row.provider
  const email = row.kind === 'login' && row.account && /^[A-Za-z0-9_.@+-]{3,100}$/.test(row.account) && !/[A-Za-z0-9_+-]{32,}/.test(row.account) ? row.account.toLowerCase() : null
  return email ? `${prefix}:${email}` : `${prefix}:${row.kind}:${crypto.createHash('sha256').update(row.fingerprint).digest('hex').slice(0, 12)}`
}

export function toWire(row: AccountUsage): Record<string, unknown> {
  const names = PROVIDER_NAMES[row.provider]
  const limited = row.state === 'limited' || row.state === 'no_credit'
  return {
    id: accountId(row),
    provider: row.kind === 'key' ? (names?.key ?? row.provider) : (names?.plan ?? row.provider),
    kind: row.kind === 'key' ? 'key' : 'plan',
    name: row.kind === 'key' ? row.label.replace(/ …[^ ]*$/, '') : (row.plan ?? row.label),
    hint: row.kind === 'key' ? row.label.match(/…[^ ]*$/)?.[0] : (row.account ?? row.label),
    ...(row.account && { account: row.account }),
    active: row.active,
    status: STATUS[row.state],
    ...(row.state !== 'ok' && { until: ms(row.until) ?? null }),
    ...(limited && row.last_limited && { since: ms(row.last_limited.at) }),
    ...((row.limit || row.model) && { limited_by: defined({ limit: row.limit, model: row.model }) }),
    limits: (row.windows ?? []).map((window) => ({
      id: window.name,
      label: WINDOWS[window.name]?.label ?? window.name.replaceAll('_', ' '),
      used: Math.round(window.used * 1000) / 10,
      ...(WINDOWS[window.name] && { window: WINDOWS[window.name]!.window }),
      resets_at: ms(window.resets_at) ?? null,
    })),
    ...(row.balance && { balance: { amount: row.balance.amount, unit: row.balance.currency } }),
    ...(row.spend && { spend: row.spend }),
    ...(row.extra && { extra: defined({ enabled: row.extra.enabled, used: row.extra.used ?? undefined, limit: row.extra.limit ?? undefined }) }),
    ...(row.last_limited && { last_limited: defined({ at: ms(row.last_limited.at), until: ms(row.last_limited.until), limit: row.last_limited.limit, model: row.last_limited.model }) }),
    threads: row.threads ?? [],
    read_at: Date.parse(row.checked_at),
  }
}

export async function putAccounts(bot: Pick<Bot, 'hubGateway' | 'token'>, rows: readonly AccountUsage[]): Promise<Error | Response> {
  return fetch(`${bot.hubGateway}/hub/usage/plans`, { method: 'PUT', headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ accounts: rows.map(toWire) }), signal: AbortSignal.timeout(20_000) }).catch((error: Error) => error)
}

// The newest limit seen per account. A limit that is still on is the same one, not a new one.
export type LastLimited = Record<string, NonNullable<AccountUsage['last_limited']>>
export function noteLimited({ before, id, state, now }: { before: LastLimited; id: string; state: Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'>; now: number }): LastLimited {
  if (state.state !== 'limited' && state.state !== 'no_credit') return before
  const known = before[id]
  if (known && known.until === state.until && known.model === state.model && known.limit === state.limit) return before
  return { ...before, [id]: { at: new Date(now).toISOString(), ...(state.until && { until: state.until }), ...(state.model && { model: state.model }), ...(state.limit && { limit: state.limit }) } }
}

const PROVIDERS = new Set(['anthropic', 'openai'])
const ASK_EVERY_MS = 5 * 60_000
const REPORT_GAP_MS = 60_000
const TICK_MS = 30_000

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) }).catch(() => null)
  return response?.ok ? response.json().catch(() => null) : null
}

export function startAccountUsage(bot: Bot, { tickMs = TICK_MS, askEveryMs = ASK_EVERY_MS }: { tickMs?: number; askEveryMs?: number } = {}): () => void {
  if (!bot.hubGateway) return () => undefined
  // What the providers last said per credential: asked again only every few minutes.
  const asked = new Map<string, { at: number; fields: Partial<AccountUsage> }>()
  const limitedFile = path.join(bot.dataDir, 'account-limits.json')
  const readLimited = (): LastLimited => {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(limitedFile, 'utf8'))
      return isRecord(value) ? (value as LastLimited) : {}
    } catch {
      return {}
    }
  }
  let limited = readLimited()
  const spend = createKeySpend({ dataDir: bot.dataDir, dbFile: bot.opencodeDbFile })
  // Counting tokens costs nothing, and Anthropic refuses it for a key with no credit left.
  async function keyHasCredit(key: string): Promise<boolean | null> {
    const response = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
      method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }), signal: AbortSignal.timeout(15_000),
    }).catch(() => null)
    if (!response) return null
    if (response.ok) return true
    return /credit balance/i.test(await response.text().catch(() => '')) ? false : null
  }
  let lastSent = ''
  let lastSentAt = 0
  let missing = false
  let running = false

  async function collect(now: number): Promise<AccountUsage[] | null> {
    const credentials = await oc(bot, 'credential.list', (client) => client.credential.list())
    if (credentials instanceof Error) return null
    const rpc = await oc(bot, 'rpc.fallback.blocks', (client) => client.rpc.call({ rpcID: 'fallback', method: 'blocks', input: {}, location: { directory: bot.dataDir } }))
    const output = rpc instanceof Error ? null : rpc.output
    const blocks: Block[] = isRecord(output) && Array.isArray(output['blocks']) ? output['blocks'].flatMap((block): Block[] => (isRecord(block) && typeof block['credentialID'] === 'string' && typeof block['until'] === 'number' ? [{ credentialID: block['credentialID'], modelID: String(block['modelID'] ?? '*'), until: block['until'], reason: String(block['reason'] ?? ''), ...(text(block['claim']) && { claim: text(block['claim'])! }) }] : []))
      : []
    const rows: AccountUsage[] = []
    // What was answered since the last tick goes to the key each provider runs on now.
    const activeKeys = new Map(credentials.filter((c) => c.active && c.value.type === 'key').map((c) => [c.integrationID, c.id] as const))
    await spend.count(now, activeKeys)
    for (const credential of credentials) {
      if (!PROVIDERS.has(credential.integrationID)) continue
      const value = credential.value
      const base = { id: credential.id, provider: credential.integrationID, active: credential.active, checked_at: new Date(now).toISOString() }
      if (value.type === 'key') {
        const key = value.key
        const before = asked.get(credential.id)
        let fields = before?.fields ?? {}
        if (credential.integrationID === 'anthropic' && (!before || now - before.at >= askEveryMs)) {
          const credit = await keyHasCredit(key)
          fields = credit === null ? fields : { state: credit ? 'ok' : 'no_credit', checked_at: base.checked_at }
          asked.set(credential.id, { at: now, fields })
        }
        const state = blockState({ blocks, credentialID: credential.id, kind: 'key', now }) ?? { state: fields.state ?? ('ok' as const) }
        limited = noteLimited({ before: limited, id: credential.id, state, now })
        rows.push({ ...base, ...(fields.checked_at && { checked_at: fields.checked_at }), kind: 'key', ...((s) => (s ? { spend: s } : {}))(spend.spendOf(credential.id, now)), fingerprint: crypto.createHash('sha256').update(key).digest('hex'), label: `${credential.label} …${key.slice(-4)}`, ...state, ...(credential.active && { threads: providerThreads(bot.store.getState().threads, credential.integrationID) }), ...(limited[credential.id] && { last_limited: limited[credential.id] }) })
        continue
      }
      if (value.type !== 'oauth') continue
      const before = asked.get(credential.id)
      let fields = before?.fields ?? {}
      if (value.expires > now && (!before || now - before.at >= askEveryMs)) {
        if (credential.integrationID === 'anthropic') {
          const headers = { authorization: `Bearer ${value.access}`, 'anthropic-beta': 'oauth-2025-04-20' }
          const [profile, usage] = await Promise.all([getJson('https://api.anthropic.com/api/oauth/profile', headers), getJson('https://api.anthropic.com/api/oauth/usage', headers)])
          const { windows, extra } = claudeWindows(usage)
          fields = { ...fields, ...claudePlan(profile), ...(usage !== null && { windows }), ...(extra && { extra }), ...(usage !== null && { checked_at: base.checked_at }) }
        } else {
          const account = isRecord(value.metadata) ? text(value.metadata['accountID']) : undefined
          const { limited: _limited, ...rest } = chatgptUsage(await getJson('https://chatgpt.com/backend-api/wham/usage', { authorization: `Bearer ${value.access}`, ...(account && { 'chatgpt-account-id': account }) }))
          fields = { ...fields, ...rest, ...(rest.windows && { checked_at: base.checked_at }) }
        }
        asked.set(credential.id, { at: now, fields })
      }
      const health = loginState(bot.dataDir, `${credential.integrationID}/${credential.label}`)
      const blocked = blockState({ blocks, credentialID: credential.id, kind: 'login', now }) ?? (health === 'dead' ? { state: 'needs_login' as const } : health === 'unreachable' ? { state: 'unreachable' as const } : null)
      // A window the provider reports as full is a limit also where no rotation plugin tracks it.
      const full = fields.windows?.filter((window) => window.used >= 1).sort((a, b) => (b.resets_at ?? '').localeCompare(a.resets_at ?? ''))[0]
      const state: Pick<AccountUsage, 'state' | 'until' | 'model' | 'limit'> = blocked ?? (full ? { state: 'limited', ...(full.resets_at && { until: full.resets_at }), limit: full.name } : { state: 'ok' })
      limited = noteLimited({ before: limited, id: credential.id, state, now })
      rows.push({ ...base, kind: 'login', fingerprint: credential.id, label: credential.label, ...fields, ...state, ...(credential.active && { threads: providerThreads(bot.store.getState().threads, credential.integrationID) }), ...(limited[credential.id] && { last_limited: limited[credential.id] }) })
    }
    // An account that was removed is forgotten.
    const kept = Object.fromEntries(Object.entries(limited).filter(([id]) => rows.some((row) => row.id === id)))
    if (JSON.stringify(kept) !== JSON.stringify(readLimited())) fs.writeFileSync(limitedFile, JSON.stringify(kept), { mode: 0o600 })
    limited = kept
    return rows
  }

  async function tick() {
    if (running) return
    running = true
    try {
      const now = Date.now()
      const rows = await collect(now)
      if (!rows) return
      // Times of a check are not a change worth a report by themselves.
      const digest = JSON.stringify(rows.map(toWire).map(({ read_at: _at, ...row }) => row))
      if (digest === lastSent || now - lastSentAt < REPORT_GAP_MS) return
      const response = await putAccounts(bot, rows)
      if (response instanceof Error || !response.ok) {
        // A hub from before this route, or one with an older form of it (it answers 400): said once,
        // then tried again each minute without a word, so reports start by themselves when the hub is updated.
        if (!missing) logger.warn(`usage report not taken by the hub, trying again each minute: ${response instanceof Error ? response.message : `${response.status} ${(await response.text().catch(() => '')).slice(0, 200)}`}`)
        missing = true
        lastSentAt = now
        return
      }
      if (missing) logger.log('usage report taken by the hub again')
      missing = false
      lastSent = digest
      lastSentAt = now
      logger.log(`reported ${rows.length} account(s) to the hub`)
    } finally {
      running = false
    }
  }

  const first = setTimeout(() => void tick(), 45_000)
  const timer = setInterval(() => void tick(), tickMs)
  first.unref()
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}
