// Fork: the bot keeps reaching Discord while the machine's resolver stalls.
//
// A stalled resolver makes every new connection wait in getaddrinfo past the 10 s connect limit
// ("Connect Timeout Error (attempted address: discord.com:443...)"), and each waiting lookup holds
// one of libuv's four worker threads, which file reads share. So for the bot process:
//
//   lookup(host) ─▶ answered in the last minute?  ─ yes ─▶ that answer, no lookup
//                 ─▶ one real lookup per host at a time (later callers join it)
//                      answers within 2.5 s ─▶ that answer, remembered
//                      slow or failing      ─▶ the last answer of the past day, if there is one
//                                              (the lookup carries on and refreshes it)
//
// A name never seen before still waits for the resolver: there is nothing to fall back on.

import dns from 'node:dns'
import net from 'node:net'

type Address = { address: string; family: number }
type RealLookup = (hostname: string, options: { all: true; family?: number; hints?: number }) => Promise<Address[]>

const FRESH_MS = 60_000
const STALE_MS = 24 * 3_600_000
const PATIENCE_MS = 2_500

export function createCachedLookup({
  lookup,
  now = Date.now,
  patienceMs = PATIENCE_MS,
  onStale = () => undefined,
}: {
  lookup: RealLookup
  now?: () => number
  patienceMs?: number
  onStale?: (hostname: string, why: string) => void
}) {
  const answers = new Map<string, { at: number; addresses: Address[] }>()
  const asking = new Map<string, Promise<Address[]>>()

  return async function resolve(hostname: string, options: { family?: number; hints?: number } = {}): Promise<Address[]> {
    const key = `${hostname.toLowerCase()} ${options.family ?? 0} ${options.hints ?? 0}`
    const known = answers.get(key)
    if (known && now() - known.at < FRESH_MS) return known.addresses
    let running = asking.get(key)
    if (!running) {
      running = lookup(hostname, { all: true, ...(options.family && { family: options.family }), ...(options.hints && { hints: options.hints }) })
        .then((addresses) => {
          if (addresses.length > 0) answers.set(key, { at: now(), addresses })
          return addresses
        })
        .finally(() => asking.delete(key))
      asking.set(key, running)
      // A caller that took the stale answer leaves this one unobserved.
      running.catch(() => undefined)
    }
    if (!known || now() - known.at > STALE_MS) return running
    let timer: ReturnType<typeof setTimeout> | undefined
    const slow = new Promise<'slow'>((settle) => { timer = setTimeout(() => settle('slow'), patienceMs) })
    const result = await Promise.race([running.catch((error: Error) => error), slow])
    clearTimeout(timer)
    if (result === 'slow' || result instanceof Error || result.length === 0) {
      onStale(hostname, result === 'slow' ? `no answer in ${patienceMs} ms` : result instanceof Error ? result.message : 'an empty answer')
      return known.addresses
    }
    return result
  }
}

let installed = false

// Replaces `dns.lookup` for this process: Node's sockets, and so discord.js, its gateway and fetch,
// read it from the module when they connect.
export function installDnsCache({ log }: { log: (line: string) => void }): void {
  if (installed) return
  installed = true
  const original = dns.lookup
  const said = new Map<string, number>()
  const resolve = createCachedLookup({
    lookup: (hostname, options) => new Promise((settle, reject) => original(hostname, options, (error, addresses) => (error ? reject(error) : settle(addresses)))),
    onStale: (hostname, why) => {
      // Once a minute per name: a stall touches every request.
      if (Date.now() - (said.get(hostname) ?? 0) < 60_000) return
      said.set(hostname, Date.now())
      log(`the resolver did not answer for ${hostname} (${why}): using its last known addresses`)
    },
  })
  type Callback = (error: NodeJS.ErrnoException | null, address?: string | Address[], family?: number) => void
  const patched = (hostname: string, second?: unknown, third?: unknown) => {
    const callback = (typeof second === 'function' ? second : third) as Callback
    const options: dns.LookupOptions = typeof second === 'number' ? { family: second } : typeof second === 'object' && second !== null ? (second as dns.LookupOptions) : {}
    // Addresses and empty names never reach a resolver: left to Node.
    if (!hostname || net.isIP(hostname)) return (original as (...args: unknown[]) => unknown)(hostname, second, third)
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : typeof options.family === 'number' ? options.family : 0
    resolve(hostname, { ...(family && { family }), ...(options.hints && { hints: options.hints }) }).then(
      (addresses) => {
        if (options.all) return callback(null, addresses)
        const first = addresses[0]
        if (!first) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }))
        callback(null, first.address, first.family)
      },
      (error: NodeJS.ErrnoException) => callback(error),
    )
    return {}
  }
  ;(dns as { lookup: unknown }).lookup = Object.assign(patched, { __promisify__: dns.lookup.__promisify__ })
}
