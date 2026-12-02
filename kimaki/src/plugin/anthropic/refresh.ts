// Fork: a token refresh that cannot lose a login.
//
// Anthropic refresh tokens are single use: the answer to a refresh carries the next one, and the
// old one stops working at once. OpenCode 2.2 gives a refresh 30 s and then drops its answer, and
// stores the answer only after the plugin returns. So a slow answer, a dropped connection or a
// restart between the answer and the store left a login holding a token the provider had already
// replaced ("Refresh token not found or invalid"), which only a new sign-in repairs.
//
//   refresh(old) ─▶ journal has an answer for old? ─ yes ─▶ return it (no request)
//                    │ no
//                    ├─ old known dead (invalid_grant seen)? ─ yes ─▶ same error, no request (asked again
//                    │                                              hourly three times, then daily)
//                    ▼
//        one request per old token at a time (later callers join it, also after OpenCode gave up)
//                    ▼
//        answer ─▶ written to the journal and flushed to disk ─▶ returned
//        no answer (network, 5xx, 429) ─▶ a short wait, then the same request again
//
// The journal is one small file per answer in OpenCode's data folder, readable by the owner only,
// like OpenCode's own database that holds the same tokens. An entry is dropped once OpenCode asks
// to refresh the token it carries (so it was stored), or after 30 days.
//
// Nothing here knows the provider: `request` does the HTTP call.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type Tokens = { access: string; refresh: string; expires: number }
// `definite`: the provider answered that this token is finished (invalid_grant). Anything else
// (network, timeout, 5xx, 429) may pass, so the login is not dead.
export class RefreshFailure extends Error {
  readonly definite: boolean
  constructor(message: string, definite: boolean, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RefreshFailure'
    this.definite = definite
  }
}

export type TokenRequest = (refreshToken: string, signal: AbortSignal) => Promise<Tokens | RefreshFailure>

const JOURNAL_KEEP_MS = 30 * 24 * 3_600_000
const DEAD_PROBE_MS = 24 * 3_600_000
const DEAD_REPROBE_MS = 3_600_000
// OpenCode refreshes a token in its last five minutes; an answer already this old is refreshed again.
const STALE_MS = 5 * 60_000

export const tokenHash = (token: string) => crypto.createHash('sha256').update(token).digest('hex')

function writeAtomic(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const fd = fs.openSync(temp, 'w', 0o600)
  try {
    fs.writeSync(fd, JSON.stringify(value))
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(temp, file)
  // The rename itself must survive a power cut.
  try {
    const dir = fs.openSync(path.dirname(file), 'r')
    try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
  } catch { /* not every platform can sync a folder */ }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export function createRefresher({
  dir,
  request,
  now = Date.now,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  attemptTimeoutMs = 90_000,
  retryWaitsMs = [1_500, 5_000],
  log = () => undefined,
}: {
  dir: string
  request: TokenRequest
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  attemptTimeoutMs?: number
  retryWaitsMs?: readonly number[]
  log?: (line: string) => void
}) {
  const journalFile = (hash: string) => path.join(dir, 'journal', `${hash}.json`)
  const deadFile = (hash: string) => path.join(dir, 'dead', `${hash}.json`)
  const inFlight = new Map<string, Promise<Tokens | RefreshFailure>>()

  type Entry = Tokens & { at: number }
  const journaled = (hash: string): Entry | null => {
    const entry = readJson<Entry>(journalFile(hash))
    return entry && typeof entry.access === 'string' && typeof entry.refresh === 'string' && typeof entry.expires === 'number' ? entry : null
  }

  function prune() {
    for (const kind of ['journal', 'dead']) {
      let names: string[] = []
      try { names = fs.readdirSync(path.join(dir, kind)) } catch { continue }
      for (const name of names) {
        const file = path.join(dir, kind, name)
        try {
          if (now() - fs.statSync(file).mtimeMs > JOURNAL_KEEP_MS) fs.rmSync(file, { force: true })
        } catch { /* gone meanwhile */ }
      }
    }
  }

  // A marker while the provider is being asked: a restart script can wait for the folder to be empty,
  // and a marker left behind says a refresh was cut off (its answer, if any, was lost).
  const flightFile = (hash: string) => path.join(dir, 'in-flight', `${hash}.json`)

  async function ask(old: string): Promise<Tokens | RefreshFailure> {
    const hash = tokenHash(old)
    if (fs.existsSync(flightFile(hash))) log(`an earlier refresh of ${hash.slice(0, 8)} was cut off before its answer was saved`)
    try { writeAtomic(flightFile(hash), { at: now(), pid: process.pid }) } catch { /* a marker only */ }
    try {
      return await asking(old, hash)
    } finally {
      fs.rmSync(flightFile(hash), { force: true })
    }
  }

  async function asking(old: string, hash: string): Promise<Tokens | RefreshFailure> {
    let last: RefreshFailure | null = null
    for (let attempt = 0; attempt <= retryWaitsMs.length; attempt++) {
      if (attempt > 0) await sleep(retryWaitsMs[attempt - 1]!)
      const answer = await request(old, AbortSignal.timeout(attemptTimeoutMs)).catch((cause: unknown) => new RefreshFailure('token request failed', false, { cause }))
      if (!(answer instanceof RefreshFailure)) {
        // On disk before anyone else sees it: from here on the new token cannot be lost.
        writeAtomic(journalFile(hash), { ...answer, at: now() } satisfies Entry)
        fs.rmSync(deadFile(hash), { force: true })
        log(`refreshed ${hash.slice(0, 8)} -> ${tokenHash(answer.refresh).slice(0, 8)}, expires ${new Date(answer.expires).toISOString()}${attempt ? ` (attempt ${attempt + 1})` : ''}`)
        return answer
      }
      last = answer
      if (answer.definite) {
        // After a lost answer the provider has already replaced this token: say so, it explains the death.
        const lost = attempt > 0
        const count = (readJson<{ count?: number }>(deadFile(hash))?.count ?? 0) + 1
        writeAtomic(deadFile(hash), { at: now(), message: answer.message, lost, count })
        log(`dead ${hash.slice(0, 8)}: ${answer.message}${lost ? ' (after an unanswered attempt: its answer was lost)' : ''}`)
        return answer
      }
      log(`no answer for ${hash.slice(0, 8)} (attempt ${attempt + 1}): ${answer.message}`)
    }
    return last!
  }

  // The next tokens for `old`. Never asks the provider twice for the same token at the same time,
  // and never asks at all when an earlier answer is on disk.
  async function refresh(old: string): Promise<Tokens | RefreshFailure> {
    let current = old
    // An answer OpenCode never stored (it gave up waiting, or stopped before storing it).
    for (let hop = 0; hop < 8; hop++) {
      const entry = journaled(tokenHash(current))
      if (!entry) break
      if (entry.expires > now() + STALE_MS) {
        log(`recovered ${tokenHash(current).slice(0, 8)} from the journal`)
        return { access: entry.access, refresh: entry.refresh, expires: entry.expires }
      }
      // That answer has aged out too: carry on from the token it holds.
      current = entry.refresh
    }
    const hash = tokenHash(current)
    // A finished token is not asked about on every round: after an hour, three times, then once a day.
    const dead = readJson<{ at: number; message: string; count?: number }>(deadFile(hash))
    if (dead && now() - dead.at < ((dead.count ?? 1) <= 3 ? DEAD_REPROBE_MS : DEAD_PROBE_MS)) return new RefreshFailure(dead.message, true)
    const running = inFlight.get(hash)
    if (running) return running
    const started = ask(current).finally(() => inFlight.delete(hash))
    inFlight.set(hash, started)
    return started
  }

  // OpenCode asks to refresh a token only after it stored it: the answer that produced it is safe.
  function stored(token: string) {
    const target = tokenHash(token)
    let names: string[] = []
    try { names = fs.readdirSync(path.join(dir, 'journal')) } catch { return }
    for (const name of names) {
      const entry = readJson<Entry>(path.join(dir, 'journal', name))
      if (entry && typeof entry.refresh === 'string' && tokenHash(entry.refresh) === target) fs.rmSync(path.join(dir, 'journal', name), { force: true })
    }
  }

  return {
    async refresh(old: string): Promise<Tokens | RefreshFailure> {
      try { stored(old) } catch { /* housekeeping only */ }
      return refresh(old)
    },
    prune,
  }
}

// One line per refresh, with short hashes only, for checking a machine afterwards.
export function fileLog(dir = refreshDir()) {
  return (line: string) => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      fs.appendFileSync(path.join(dir, 'refresh.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    } catch { /* a log only */ }
  }
}

// Where the journal lives: beside OpenCode's database.
export function refreshDir(): string {
  const data = process.env['XDG_DATA_HOME'] || path.join(process.env['HOME'] ?? '.', '.local', 'share')
  return path.join(data, 'opencode', 'kimaki-anthropic')
}

// What the last keepalive round found, without any token: for a person or a script to read.
export type LoginState = { integration: string; label: string; state: 'ok' | 'dead' | 'unreachable'; error?: string }
export function writeLoginStates(logins: readonly LoginState[], dir = refreshDir()) {
  try {
    writeAtomic(path.join(dir, 'logins.json'), { at: new Date().toISOString(), logins })
  } catch { /* a report only */ }
}

export function readLoginStates(dir = refreshDir()): LoginState[] {
  return readJson<{ logins?: LoginState[] }>(path.join(dir, 'logins.json'))?.logins ?? []
}
