// Fork: copied unchanged from public Vocorum d411c35b (masking as of 6f838039): src/workspace-board.ts from "// --- Masking"
// through cleanBlock, then maskBlocks, and SECRET_NAME and SECRET_PATTERNS from src/discord/local.ts.
// It is the hub's own masking, run before publishing so the hub stores exactly what Kimaki sent.
import { blockText, checkBlock, readBlock, splitBoard, type Parsed } from './board-blocks.ts'

const NAME_PART = '[A-Z0-9_]{0,64}'
const SHORT_SECRET = '(?:KEYS?|PASS(?:WD|WDS|PHRASE|CODE)?|PWD|SEEDS?)'
export const SECRET_NAME = `(?:${NAME_PART}(?:TOKEN|SECRET|PASSWORD|MNEMONIC|PRIVATE)${NAME_PART}|(?:${NAME_PART}_)?${SHORT_SECRET}(?:_${NAME_PART})?)`

export const SECRET_PATTERNS: Record<string, RegExp> = {
  discord_token: /[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g,
  openai_or_anthropic_key: /sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  github_token: /gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/g,
  aws_key: /AKIA[0-9A-Z]{16}/g,
  google_key: /AIza[0-9A-Za-z_-]{35}/g,
  slack_token: /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  telegram_bot_token: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g,
  private_key_block: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  // Only the first eyJ of an unbroken run can start a token (a later one would end at the same
  // dot), so the look-behind skips the others: without it a long run is read again from every
  // eyJ in it. It matches exactly what the pattern matches without it.
  jwt: /(?<!eyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // The rotate list never loses a name it flagged before: any name containing KEY, PASS or
  // SEED (so MONKEY too) as well as every name above.
  env_secret: new RegExp(`^(?:[A-Z]${NAME_PART}(?:KEY|PASS|SEED)${NAME_PART}|(?=[A-Z])${SECRET_NAME})\\s*=\\s*\\S{8,}`, 'gm'),
}

// --- Masking. Everything a board holds passes through mask(): its title, its text, every string
// of a block. Each pattern reads its input once (no part of one can match what another part
// of it can), so the time grows with the size of the text; tests/workspace-board-masking
// measures every shape. Kimaki keeps a copy of these rules: change them together.
const REDACTED = '[redacted]'
// A private key block, its material included (the import scanner flags only the header).
const PEM = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g
// A name, then "=", ":" or ":=", wherever a name can start: at the start of the text, after
// any character that is not part of a name (an indent, a diff mark, a list or quote marker, a
// prompt, a timestamp, a table pipe, a backtick, a quote), or after an escaped line end or tab
// in raw JSON. Not "==", "=>", "=~" or "::". An optional field's "?" may stand before the colon.
const ASSIGNED = /(?:(?<![A-Za-z0-9_])|(?<=\\[ntr]))([A-Za-z_][A-Za-z0-9_]{0,159})["'`]?\??[ \t]*(:=|[=:])(?![=>~:])[ \t]*/g
const HYPHENATED = /[A-Za-z0-9_-]/
// The name rule shared with the import scanner, in any letter case, and its short words
// (KEY, PASS, PWD, SEED) as the last or a middle word of a camelCase name: apiKey, sshKeyFile.
const SECRET_WORD = new RegExp(`^${SECRET_NAME}$`, 'i')
const SECRET_CAMEL = /[a-z0-9](?:Keys?|Pass(?:wd|wds|phrase|code)?|Pwd|Seeds?)(?![a-z])/
// The words of a name, in lower case: db_pass, dbPass and DBPass are "db" and "pass".
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean)
// How much a name says about its value.
//   STRONG   The value is a credential whatever it looks like: a name with PASSWORD, SECRET,
//            MNEMONIC or TOKEN (not TOKENS) anywhere in it, or with the word PASSWD, PWD,
//            PASSCODE or PASSPHRASE; PASS or SEED with another word (db_pass, wallet_seed); and
//            KEY or KEYS with another word (api_key, private_key, apiKey). An unknown other word
//            errs to strong.
//   COUNTED  Bare PASS, and SEED or SEEDS bare or with a word that makes it a generator's
//            (random_seed): a credential unless the value is a number or an outcome.
//   WEAK     Often something else: bare KEY and KEYS, PRIVATE, TOKENS, and a key, a token or a
//            seed whose other words are all plainly harmless (sort_key, token_count), and key_id.
const NOT_SECRET = 0, WEAK = 1, COUNTED = 2, STRONG = 3
const CREDENTIAL = /PASSWORD|SECRET|MNEMONIC/i
const ONE_TOKEN = /TOKEN(?!S)/i
const CREDENTIAL_WORDS = new Set(['passwd', 'passwds', 'pwd', 'passcode', 'passphrase'])
const HARMLESS_KEYS = new Set(['sort', 'primary', 'foreign', 'partition', 'cache', 'public', 'index', 'group', 'row', 'map', 'lookup', 'shortcut', 'hot'])
const HARMLESS_TOKENS = new Set(['count', 'counts', 'limit', 'limits', 'usage', 'budget', 'total'])
const HARMLESS_SEEDS = new Set(['random', 'rand', 'rng', 'np', 'numpy', 'torch', 'manual', 'shuffle', 'sample', 'noise'])
function nameStrength(name: string) {
  if (!SECRET_WORD.test(name) && !SECRET_CAMEL.test(name)) return NOT_SECRET
  const parts = words(name), besides = (...own: string[]) => parts.filter(part => !own.includes(part))
  const only = (others: string[], harmless: Set<string>) => others.length > 0 && others.every(part => harmless.has(part))
  if (CREDENTIAL.test(name) || parts.some(part => CREDENTIAL_WORDS.has(part))) return STRONG
  if (ONE_TOKEN.test(name) && !(parts.includes('token') && only(besides('token'), HARMLESS_TOKENS))) return STRONG
  if (parts.includes('key') || parts.includes('keys')) {
    const others = besides('key', 'keys')
    if (others.length && !only(others, HARMLESS_KEYS) && !(others.length === 1 && others[0] === 'id')) return STRONG
  }
  let counted = false
  if (parts.includes('pass')) { if (besides('pass').length) return STRONG; counted = true }
  if (parts.includes('seed') || parts.includes('seeds')) {
    const others = besides('seed', 'seeds')
    if (others.length && !only(others, HARMLESS_SEEDS)) return STRONG
    counted = true
  }
  return counted ? COUNTED : WEAK
}
// PASS alone, or with a word that makes it a test result. After a colon such a name is a label
// far more often than a password, and nothing read colons before: there it is weak.
const PASS_OUTCOMES = new Set(['rate', 'count', 'counts', 'total', 'percent', 'pct', 'ratio'])
const passOutcome = (name: string) => { const parts = words(name); return parts.includes('pass') && parts.every(part => part === 'pass' || PASS_OUTCOMES.has(part)) }
// Of those names, the ones whose value is several words by nature: a seed phrase, a passphrase.
const PART = '[A-Z0-9_]{0,64}'
const PHRASE_WORD = new RegExp(`^(?:${PART}MNEMONIC${PART}|(?:${PART}_)?(?:PASSPHRASE|SEEDS?)(?:_${PART})?)$`, 'i')
const PHRASE_CAMEL = /[a-z0-9](?:Passphrase|Seeds?)(?![a-z])/
const phraseName = (name: string) => PHRASE_WORD.test(name) || PHRASE_CAMEL.test(name)
// A label or a table cell that is nothing but a name (an HTTP header's hyphens count as "_").
const NAME_ONLY = /^[ \t]*["'`]?([A-Za-z_][A-Za-z0-9_-]{0,159})["'`]?[ \t]*:?[ \t]*$/
const labelStrength = (label: unknown) => { const m = typeof label === 'string' && label.length <= 200 ? NAME_ONLY.exec(label) : null; return m ? nameStrength(m[1]!.replace(/-/g, '_')) : NOT_SECRET }
// The value of an assignment: in quotes up to the closing quote on the same line, or else up
// to the next space, less the punctuation that closes what it stands in.
const QUOTED: Record<string, RegExp> = { '"': /(?:[^"\\\n]|\\.)*/y, "'": /(?:[^'\\\n]|\\.)*/y, '`': /(?:[^`\\\n]|\\.)*/y }
const BARE = /[^\s]*/y
// A closing mark is part of the value when the value holds what it closes: fn(x), <token>.
const CLOSERS: Record<string, string> = { ',': '', ';': '', '|': '', ')': '(', ']': '[', '}': '{', '>': '<', '"': '"', "'": "'", '`': '`' }
// What a value can be without being a secret. A state, under any name. Text with no letter or
// digit in it ("-", "***"), under any name. A number (with separators, a date or time, a unit
// of up to three letters) or a test's outcome, under a name that is not strong.
const STATE = /^(?:true|false|yes|no|on|off|ok|null|none|nil|undefined|enabled|disabled|required|optional|unset)$/i
const OUTCOME = /^(?:pass|passed|fail|failed|skipped)$/i
const NO_TEXT = /^[^\p{L}\p{N}]+$/u
const NUMBER = /^[-+]?[$£€]?\d[\d.,_:/TZ+-]*[A-Za-z%]{0,3}$/
// A number, a state or an outcome, the last two also with the mark that ends their sentence.
// (Only short values are looked at for that.)
function count(value: string) {
  if (NUMBER.test(value)) return true
  const word = value.length <= 12 ? value.replace(/[.!?]+$/, '') : value
  return STATE.test(word) || OUTCOME.test(word)
}
// Could this value be a secret, under a name of this strength?
//   STRONG   yes, whatever it is: a number, a date, one character. Not a state, not "***".
//   COUNTED  yes, unless it is a number, a state or an outcome.
//   WEAK     only when it looks like one: twenty characters of anything; four with a digit;
//            eight with something other than letters; and eight letters when it is `literal`
//            (written in quotes or after "="), where a word is a value and not the next word
//            of a sentence.
function secretLike(value: string, strength: number, literal: boolean) {
  if (!value || NO_TEXT.test(value)) return false
  if (strength === STRONG) return !STATE.test(value)
  if (count(value)) return false
  if (strength === COUNTED) return true
  if (value.length >= 20) return true
  if (/\d/.test(value)) return value.length >= 4
  return value.length >= 8 && (literal || /[^A-Za-z]/.test(value))
}
// A line of an env file: the name starts the line (after an indent, a diff mark, "export") and
// "=" follows. Its value may hold spaces without quotes, so it is the rest of the line. Under
// a name that is not strong, a line whose value starts with a number, a state or an outcome is
// left to its first word: a count with a note after it, not a secret.
const LINE_LEAD = /(?:^|\n)[ \t]*(?:[+\-][ \t]*)?(?:export[ \t]+)?$/
// After a colon a type is not a value: `password: string`, `token?: string | undefined`,
// `secret: Optional[str]`. Only these words, in any letter case, with `?`, `!` or `[]` after them, a
// length as in varchar(255), joined by `|`, or inside one of these generics (two deep at most).
// Every repeat is bounded, so the expression is read once and is never long.
const TYPE_WORD = '(?:string|number|boolean|bool|str|int|float|bytes|any|unknown|object|buffer|text|varchar|uuid|null|undefined|none)'
const TYPE_ATOM = `${TYPE_WORD}(?:\\(\\d{1,5}\\))?(?:\\[\\]|[?!]){0,4}`
const GENERIC = '(?:Optional|Promise|Awaitable|Array|ReadonlyArray|List|Sequence|Set|Record|Dict|Map|Union|Readonly|Partial|Final)'
const SP = '[ \\t]{0,8}'
const union = (type: string) => `${type}(?:${SP}\\|${SP}${type}){0,7}`
const generic = (inner: string) => `(?:${GENERIC}[<\\[]${SP}${inner}(?:${SP},${SP}${inner}){0,7}${SP}[>\\]](?:\\[\\]|[?!]){0,4}|${TYPE_ATOM})`
const TYPE = new RegExp(union(generic(union(generic(union(TYPE_ATOM))))), 'iy')
// What may follow a type for it to be one: the end of the line, a mark that closes or separates,
// a comment, or "=" and a default (group 1), which is then judged as any assigned value.
const AFTER_TYPE = /^[ \t]{0,64}(?:(=)(?![=>~])[ \t]{0,64}|$|[\n\r,;)}\]>{#]|\/\/)/
// An Authorization header's credential (after its scheme, if it names one), a bearer token
// anywhere, and the password in a URL.
const AUTHORIZATION = /\b((?:Proxy-)?Authorization["'`]?[ \t]*[:=][ \t]*["'`]?(?:[A-Za-z][A-Za-z0-9_-]{0,19}[ \t]+)?)([^\s"'`,;|]{4,})/gi
const BEARER = /\b(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{16,}/g
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/]{0,256}:)[^\s@/]{1,1024}(?=@)/gi

// name=value, name: value and "name": "value": the name stays, a value that could be a secret
// goes. The scan moves on from the end of each value it has judged, so nothing is read twice.
function maskAssigned(text: string) {
  let out = '', from = 0
  ASSIGNED.lastIndex = 0
  for (let m = ASSIGNED.exec(text); m; m = ASSIGNED.exec(text)) {
    // A name written with hyphens (--api-key, x-api-key) is judged with the words before it.
    let lead = m.index
    if (text[lead - 1] === '-') while (lead > 0 && m.index - lead < 64 && HYPHENATED.test(text[lead - 1]!)) lead--
    const name = lead < m.index ? text.slice(lead, m.index).replace(/-/g, '_') + m[1]! : m[1]!
    let strength = nameStrength(name) || nameStrength(m[1]!)
    if (!strength) continue
    let at = ASSIGNED.lastIndex, sep = m[2]!
    if (sep === ':') {
      TYPE.lastIndex = at
      const after = TYPE.test(text) ? AFTER_TYPE.exec(text.slice(TYPE.lastIndex, TYPE.lastIndex + 66)) : null
      // A type and nothing more: not a value. A type and a default: the default is the value.
      if (after && !after[1]) { ASSIGNED.lastIndex = TYPE.lastIndex; continue }
      if (after) { at = TYPE.lastIndex + after[0].length; sep = '=' }
    }
    if (sep === ':' && passOutcome(name)) strength = WEAK
    const quote = QUOTED[text[at] ?? '']
    const start = quote ? at + 1 : at, rest = quote ?? BARE
    // Masked already (a key shape, or text the hub kept before): leave it as it is.
    if (text.startsWith(REDACTED, start)) { ASSIGNED.lastIndex = start + REDACTED.length; continue }
    rest.lastIndex = start
    rest.exec(text)
    let end = rest.lastIndex
    if (!quote) for (let n = 0; n < 8 && end > start; n++, end--) {
      const opener = CLOSERS[text[end - 1]!]
      if (opener === undefined || (opener && text.slice(start, end - 1).includes(opener))) break
    }
    const word = text.slice(start, end)
    // Two values run to the end of their line when they are not in quotes: an env line's, and a
    // seed phrase or passphrase of two words or more, wherever its name stands.
    const phrase = strength !== WEAK && phraseName(name), envLine = sep === '=' && LINE_LEAD.test(text.slice(Math.max(0, m.index - 64), m.index))
    if (!quote && word && (strength === STRONG || !count(word)) && (phrase || envLine)) {
      // Judged on its first characters, so the line is read to its end only when it is masked to its end.
      const near = text.slice(start, start + 24), stop = near.indexOf('\n')
      if (secretLike((stop < 0 ? near : near.slice(0, stop)).trimEnd(), strength, true)) {
        const eol = stop < 0 ? text.indexOf('\n', start + 24) : start + stop
        const line = text.slice(start, eol < 0 ? text.length : eol).trimEnd()
        if (envLine || /\s/.test(line)) end = Math.max(end, start + line.length)
      }
    }
    if (secretLike(text.slice(start, end), strength, Boolean(quote) || sep !== ':')) { out += text.slice(from, start) + REDACTED; from = end }
    ASSIGNED.lastIndex = end
  }
  return from ? out + text.slice(from) : text
}

// Encoded data: a data: URL's base64, or any unbroken base64 run of 1 KB or more with a + or /
// in it (an inlined picture, a font). In a megabyte of it the key and token shapes match by
// chance, and no one reads a secret out of it, so it is not scanned. A web token's parts are
// base64url (no + or /) and are still read; PEM keys are found before this (broken into lines).
const BASE64_RUN = /(?:data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,)?[A-Za-z0-9+/]{1024,}={0,2}/g
export const encodedRuns = (text: string) => [...text.matchAll(BASE64_RUN)].filter((m) => m[0].startsWith('data:') || /[+/]/.test(m[0]))

export function mask(text: string) {
  if (text.length < 1024) return maskPlain(text)
  let out = '', from = 0
  for (const run of encodedRuns(text)) {
    out += maskPlain(text.slice(from, run.index)) + run[0]
    from = run.index + run[0].length
  }
  return from ? out + maskPlain(text.slice(from)) : maskPlain(text)
}

function maskPlain(text: string) {
  let safe = text.replace(PEM, REDACTED)
  // The scanner's key and token shapes. Its NAME=value rule is for its rotate list; here the rule above decides.
  for (const [kind, regex] of Object.entries(SECRET_PATTERNS)) if (kind !== 'env_secret') safe = safe.replace(regex, REDACTED)
  safe = safe.replace(AUTHORIZATION, (all, lead: string, value: string) => (secretLike(value, WEAK, false) ? lead + REDACTED : all))
  safe = safe.replace(BEARER, `$1${REDACTED}`).replace(URL_PASSWORD, `$1${REDACTED}`)
  return maskAssigned(safe)
}

// The same masking for a line of text kept elsewhere (agent-queues.ts).
export const maskSecrets = (text: string) => mask(text)

// A value kept beside a name: a status item's value under a label that is a secret's name, a
// table cell in a row or a column that starts with one, a JSON field whose key is one. One
// word only, so a sentence under the label "Key" stays.
const beside = (value: unknown, strength: number) => (strength && typeof value === 'string' && !/\s/.test(value) && secretLike(value, strength, true) ? REDACTED : value)

class TooDeep extends Error {}
// Every string of a JSON value, masked; `ids` leaves a block's ids alone (they are names the
// writer and the hub look blocks up by, and a valid one holds no secret).
function maskJson(value: unknown, ids: boolean, depth = 0, inList = false): unknown {
  // Shorter than any assignment this could find ("pwd=1").
  if (typeof value === 'string') return value.length < 5 ? value : mask(value)
  if (!value || typeof value !== 'object') return value
  if (depth > 32) throw new TooDeep()
  if (Array.isArray(value)) {
    const list = value.map(x => maskJson(x, ids, depth + 1, true))
    // A row of a table: [name, value, …].
    const row = inList ? labelStrength(list[0]) : NOT_SECRET
    return row ? list.map((x, i) => (i ? beside(x, row) : x)) : list
  }
  const o = Object.fromEntries(Object.entries(value).map(([k, x]) => [k, ids && (k === 'id' || k === 'kind') ? x : beside(maskJson(x, ids, depth + 1), labelStrength(k))]))
  if ('value' in o) o['value'] = beside(o['value'], labelStrength(o['label'] ?? o['name'] ?? o['key']))
  const { columns, rows } = o as { columns?: unknown; rows?: unknown }
  if (Array.isArray(columns) && Array.isArray(rows)) {
    const secret = columns.map(labelStrength)
    if (secret.some(Boolean)) o['rows'] = rows.map(row => (Array.isArray(row) ? row.map((x, i) => beside(x, secret[i] ?? NOT_SECRET)) : row))
  }
  return o
}

// One typed block. A key block is cut from the raw text first, since it can run across several
// strings (the lines of a log). Then the JSON is read and every decoded string masked, so a
// secret written with escapes or behind a diff mark is found, and the result validated. A
// block the masking changed is marked redacted. A block that does not validate stays text:
// `raw` is its JSON with the decoded strings masked, or, when it is not JSON at all, its text
// masked as text.
export function cleanBlock(kind: string, body: string): { parsed: Parsed; raw: string } {
  const cut = body.replace(PEM, REDACTED)
  const read = readBlock(kind, cut)
  try {
    if ('value' in read) {
      const masked = maskJson(read.value, true) as Record<string, unknown>
      const changed = cut !== body || JSON.stringify(masked) !== JSON.stringify(read.value)
      const parsed = checkBlock(kind, changed ? { ...masked, redacted: true } : masked)
      if ('block' in parsed) return { parsed, raw: '' }
      return { parsed, raw: JSON.stringify(maskJson(read.value, false)) }
    }
    // An unknown kind, or too large: still JSON, perhaps.
    return { parsed: read, raw: JSON.stringify(maskJson(JSON.parse(cut), false)) }
  } catch (error) {
    if (!(error instanceof TooDeep) && !(error instanceof SyntaxError)) throw error
    return { parsed: 'value' in read ? { invalid: `The ${kind} block is nested too deeply` } : read, raw: mask(cut) }
  }
}

// Typed blocks are cleaned and stored in canonical form. A block that fails stays text,
// masked. Blocks are never a reason to refuse a publish. Which of the valid ones draw (forty,
// one per id) is decided when the board is read, by readBoard, here as in every client.
export function maskBlocks(markdown: string) {
  return splitBoard(markdown).map((segment) => {
    if (!segment.fence) return mask(segment.text)
    const { parsed, raw } = cleanBlock(segment.fence.kind, segment.fence.body)
    if ('block' in parsed) return blockText(parsed.block)
    return mask(segment.text.slice(0, segment.text.indexOf('\n'))) + '\n' + raw + '\n' + mask(segment.text.slice(segment.text.lastIndexOf('\n') + 1))
  }).join('\n')
}
