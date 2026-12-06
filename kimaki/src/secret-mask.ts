// Fork (Vocorum secrets vault): values this process fetched from the vault, kept in memory only, and the masking
// applied to everything it writes out: Discord and hub requests (main.ts), the log (logger.ts), `kimaki secret run`
// output (cli/secret.ts). A value becomes `[secret: NAME]`, also where it appears JSON-escaped.

const known = new Map<string, string>()
// Shorter values would mask ordinary text.
const MIN_LENGTH = 4

export function rememberSecret(name: string, value: string): void {
  if (value.length < MIN_LENGTH) return
  known.set(value, name)
  const escaped = JSON.stringify(value).slice(1, -1)
  if (escaped !== value) known.set(escaped, name)
}

export function hasSecrets(): boolean {
  return known.size > 0
}

export function maskSecrets(text: string, values: ReadonlyMap<string, string> = known): string {
  if (values.size === 0 || !text) return text
  let out = text
  // Longest first: a value that contains another is replaced whole.
  for (const [value, name] of [...values].sort((a, b) => b[0].length - a[0].length)) {
    if (out.includes(value)) out = out.split(value).join(`[secret: ${name}]`)
  }
  return out
}

// A stream of chunks (a command's stdout): a value split across two chunks is still masked. Holds back at most
// the longest value's length minus one characters until the next chunk or the end.
export function createStreamMasker(values: ReadonlyMap<string, string>) {
  const longest = Math.max(0, ...[...values.keys()].map((value) => value.length))
  let pending = ''
  return {
    push(chunk: string): string {
      const text = maskSecrets(pending + chunk, values)
      if (longest <= 1) {
        pending = ''
        return text
      }
      const keep = Math.min(text.length, longest - 1)
      pending = text.slice(text.length - keep)
      return text.slice(0, text.length - keep)
    },
    end(): string {
      const rest = maskSecrets(pending, values)
      pending = ''
      return rest
    },
  }
}

export function secretMap(entries: Readonly<Record<string, string>>): Map<string, string> {
  const map = new Map<string, string>()
  for (const [name, value] of Object.entries(entries)) {
    if (value.length < MIN_LENGTH) continue
    map.set(value, name)
    const escaped = JSON.stringify(value).slice(1, -1)
    if (escaped !== value) map.set(escaped, name)
  }
  return map
}

// A request body on its way out (Discord REST, hub writes): strings and the string fields of a form are masked;
// files are sent as they are.
export function maskBody<T>(body: T): T {
  if (known.size === 0) return body
  if (typeof body === 'string') return maskSecrets(body) as T
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const out = new FormData()
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') out.append(key, maskSecrets(value))
      else out.append(key, value, value.name)
    }
    return out as T
  }
  return body
}

let fetchMasked = false
// Every fetch of this process masks its body, except the bots' own lock-port calls that carry values on purpose.
export function maskOutgoingFetch(): void {
  if (fetchMasked) return
  fetchMasked = true
  const original = globalThis.fetch
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!init?.body || known.size === 0) return original(input, init)
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (/^http:\/\/127\.0\.0\.1:\d+\/kimaki\/secret\./.test(url)) return original(input, init)
    return original(input, { ...init, body: maskBody(init.body) })
  }) as typeof fetch
}
