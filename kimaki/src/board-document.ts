// Fork: the complete Board wire format. Only explicit public Markdown enters this file.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { admit, blockText, mapStrings, parseBlock, splitBoard, type Block } from './board-blocks.ts'
import { ConfigError } from './errors.ts'

export const BOARD_NAME = 'board.panel.md'
// One cap for every producer and the hub (Vocorum BOARD_BYTES, from 363569cc); an older hub answers 413 above 16 KiB.
export const BOARD_LIMIT = 64 * 1024
export const boardError = (reason: string) => new ConfigError({ reason })

// A normal file share or prompt attachment must never register a panel as a side effect.
export function reservedBoardFile(files?: readonly { name: string }[]) {
  return files?.some(f => path.win32.basename(f.name).replace(/^\.+/, '').toLowerCase() === BOARD_NAME)
    ? boardError('board.panel.md is reserved. Use kimaki panel to publish a Board, or rename the ordinary attachment.') : null
}

// Refuse obvious credentials rather than sending even a masked original to Discord.
// This is a last line of defence; an explicit, author-curated public body is required.
const credential = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[\w-]{20,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16}|(?:mfa\.[\w-]{40,}|[\w-]{22,30}\.[\w-]{6}\.[\w-]{24,})|(?:0x)?[\da-f]{64})\b|(?:\b(?:password|passwd|mnemonic|seed[_ -]?phrase|private[_ -]?key|[\w-]*(?:api[_-]?key|access[_-]?token|bot[_-]?token|client[_-]?secret))\s*[:=]\s*\S|\bAuthorization:\s*(?:Bearer|Bot|Basic)\s+\S)/i

// The hub's names of secret variables (Vocorum src/discord/local.ts SECRET_NAME, a82eeb73):
// TOKEN, SECRET, PASSWORD, MNEMONIC or PRIVATE anywhere, or KEY(S), PASS…, PWD, SEED(S) as a
// whole part between underscores (API_KEYS, DB_PASSWD; not KEYBOARD or PASSES). Each side is
// bounded so a long name cannot backtrack quadratically.
const NAME_PART = '[A-Z0-9_]{0,64}'
const SECRET_NAME = `(?:${NAME_PART}(?:TOKEN|SECRET|PASSWORD|MNEMONIC|PRIVATE)${NAME_PART}|(?:${NAME_PART}_)?(?:KEYS?|PASS(?:WD|WDS|PHRASE|CODE)?|PWD|SEEDS?)(?:_${NAME_PART})?)`
// Everything the hub masks before storage, so it never rewrites what we sent: its secret
// assignment line (also as a diff line) and its uppercase NAME=value rule, plus token shapes.
const maskedAtHub = [
  // Unambiguous prefix: three optional runs that all take a space backtrack quadratically on a padded line.
  new RegExp(`^[ \\t]*(?:[+\\-][ \\t]*)?(?:export[ \\t]+)?${SECRET_NAME}[ \\t]*=`, 'im'),
  new RegExp(`^(?:[A-Z]${NAME_PART}(?:KEY|PASS|SEED)${NAME_PART}|(?=[A-Z])${SECRET_NAME})\\s*=\\s*\\S{8,}`, 'm'),
  /AIza[0-9A-Za-z_-]{35}|\b\d{8,10}:AA[A-Za-z0-9_-]{33}|(?<!eyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|xox[baprs]-[\w-]{10,}|[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/,
]

export function publicBoardText(s: string) {
  // Match the hub's pre-storage masking too: never upload the original to the other transport.
  return !credential.test(s) && !maskedAtHub.some((r) => r.test(s)) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\uD800-\uDFFF]/u.test(s)
}

const REMOVED = (kind: string) => `_A board:${kind} block was left out because it held a secret._`
const publicStrings = (block: Block) => { let ok = true; mapStrings(block, (s) => { if (!publicBoardText(s)) ok = false; return s }); return ok }
// Per line, so one secret in a log or patch does not take the rest with it; a diff line keeps its marker.
const maskLines = (s: string) => s.split('\n').map((line) => (publicBoardText(line) ? line : line.replace(/^([+\- ]?).*$/s, '$1[redacted]'))).join('\n')

// Typed blocks (Vocorum docs/workspace-board-blocks.md), in the hub's order: parse, mask, admit.
// A valid block is written in the hub's canonical form, so the stored attachment keeps our bytes.
// A secret in one block redacts that block (or leaves it out); it never refuses the publish.
export function prepareBlocks(markdown: string): { body: string; notes: string[] } {
  const notes: string[] = []
  const state = { blocks: 0, ids: new Set<string>() }
  let n = 0
  const body = splitBoard(markdown).map((segment) => {
    if (!segment.fence) return segment.text
    const { kind } = segment.fence, where = `Block ${++n} (board:${kind})`
    const first = parseBlock(kind, segment.fence.body)
    if (!('block' in first)) {
      if (publicBoardText(segment.text)) { notes.push(`${where} is shown as text: ${first.invalid}.`); return segment.text }
      notes.push(`${where} was left out: it did not validate and held a secret.`)
      return REMOVED(kind)
    }
    let block = first.block
    if (!publicStrings(block)) {
      const { kind: _, ...masked } = mapStrings(block, maskLines)
      const again = parseBlock(kind, JSON.stringify({ ...masked, redacted: true }))
      if (!('block' in again) || !publicStrings(again.block)) { notes.push(`${where} was left out: it held a secret.`); return REMOVED(kind) }
      notes.push(`${where} had a secret; that part shows as [redacted].`)
      block = again.block
    }
    const admitted = admit({ block }, state)
    if (!('block' in admitted)) { notes.push(`${where} is shown as text: ${admitted.invalid}.`); return segment.text }
    return blockText(admitted.block)
  }).join('\n')
  return { body, notes }
}

// `open`: ask a person's desktop Vocorum to open the Workspace for this version (not in the digest).
// `actions: 2` (Vocorum 252c9871 on): a Board with an answerable actions block asks for click ids that
// carry the version, board:<v>:<block>:<option>. Decided by the body, so every copy agrees.
export function renderBoard(title: string, markdown: string, v: number, open = false, versioned = true) {
  // JSON-quoted strings are YAML scalars and match the hub's canonical attachment bytes.
  if (!title.trim() || title !== title.trim() || Buffer.byteLength(title) > 256 || /[\r\n\t\u0085\u2028\u2029]/.test(title)) return boardError('Use a single-line public title of at most 256 bytes.')
  if (!Number.isSafeInteger(v) || v < 1) return boardError('Invalid Board version.')
  const raw = markdown.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!raw.trim() || /^---(?:\n|$)/.test(raw)) return boardError('Pass the public Markdown body without frontmatter. Kimaki writes the Board header.')
  const { body, notes } = prepareBlocks(raw)
  if (!publicBoardText(title) || !publicBoardText(body)) return boardError('Board contains private credential material or invalid text. Publish a redacted summary.')
  const actions = versioned && splitBoard(body).some((s) => s.fence?.kind === 'actions' && /"id"\s*:/.test(s.fence.body))
  const text = `---\npanel: board\ntitle: ${JSON.stringify(title)}\nv: ${v}\n${open ? 'open: true\n' : ''}${actions ? 'actions: 2\n' : ''}---\n${body}\n`
  if (Buffer.byteLength(text) > BOARD_LIMIT) return boardError('Board exceeds 64 KiB including its UTF-8 header. Shorten it: attach a long diff, log or image to the thread and reference it from a summary block.')
  return { text, body, notes, actions, digest: crypto.createHash('sha256').update(JSON.stringify([title, body])).digest('hex') }
}

export function validBoardPath(file: string) {
  const parts = file.split('/')
  return file.length <= 512 && !path.isAbsolute(file) && !path.win32.isAbsolute(file) && !/[\\:\x00-\x1f*?~]/.test(file) &&
    parts.every(p => p && !p.startsWith('.') && !/^(?:id_|wallet(?:[._-]|$)|keypair|credentials?(?:[._-]|$)|secrets?(?:[._-]|$))|\.(?:pem|p12|pfx|key|env)(?:\.|$)/i.test(p)) && /\.md$/i.test(file)
}

// Recheck on every update, including atomic saves. Never read a symlink, hardlink,
// device or an unbounded stream. Verify that the name still identifies the open file.
export async function readBoardFile(project: string, file: string, expectedRoot?: string): Promise<ConfigError | { body: string; root: string }> {
  if (!validBoardPath(file)) return boardError('Choose a visible project-relative Markdown file, without links, credentials or parent paths.')
  const failed = () => boardError('Cannot publish this file. Use a regular UTF-8 Markdown file inside the registered project, at most 64 KiB.')
  try {
    const root = await fs.promises.realpath(project)
    if ((expectedRoot && root !== expectedRoot) || root === path.parse(root).root || root === await fs.promises.realpath(os.homedir())) return failed()
    const absolute = path.join(root, file)
    if (await fs.promises.realpath(absolute) !== absolute) return failed()
    const handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(BOARD_LIMIT)) return failed()
      if (process.platform === 'linux' && await fs.promises.realpath(`/proc/self/fd/${handle.fd}`) !== absolute) return failed()
      const buf = Buffer.alloc(BOARD_LIMIT + 1)
      let n = 0
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, n)
        if (!bytesRead) break
        n += bytesRead
      }
      const after = await fs.promises.lstat(absolute, { bigint: true })
      if (n > BOARD_LIMIT || BigInt(n) !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n || after.ctimeNs !== before.ctimeNs || await fs.promises.realpath(absolute) !== absolute) return failed()
      if (await fs.promises.realpath(project) !== root) return failed()
      return { root, body: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)) }
    } finally { await handle.close() }
  } catch { return failed() }
}

// Root todos as one `board:steps` block (Vocorum docs/workspace-board-blocks.md, Steps).
const TODO_OUTCOME: Record<string, 'pending' | 'running' | 'done' | 'skipped'> = { pending: 'pending', in_progress: 'running', completed: 'done', cancelled: 'skipped' }
export function publicTodoSteps(input: unknown): string | null {
  if (!input || typeof input !== 'object' || !('todos' in input) || !Array.isArray(input.todos) || input.todos.length > 128) return null
  const items: Array<{ label: string; outcome: string; active?: true }> = []
  let active = false
  for (const todo of input.todos) {
    if (!todo || typeof todo !== 'object' || typeof todo.content !== 'string' || !todo.content.trim() || todo.content.length > 512 || /[\r\n]/.test(todo.content) || !publicBoardText(todo.content)) return null
    const outcome = TODO_OUTCOME[String(todo.status)]
    if (!outcome) return null
    const text = todo.content.trim(), label = text.length > 120 ? `${text.slice(0, 119)}…` : text
    const first = outcome === 'running' && !active
    if (first) active = true
    items.push({ label, outcome, ...(first && { active: true as const }) })
  }
  if (items.length === 0) return ''
  // At most 40 steps: finished ones go first.
  while (items.length > 40) {
    const i = items.findIndex((item) => item.outcome === 'done' || item.outcome === 'skipped')
    items.splice(i < 0 ? 40 : i, i < 0 ? items.length - 40 : 1)
  }
  const parsed = parseBlock('steps', JSON.stringify({ id: 'steps', items }))
  return 'block' in parsed ? blockText(parsed.block) : null
}

export function boardWithSteps(body: string, steps: string | null) {
  return boardWithSection(body, 'Steps', steps)
}

// On opt-in Kimaki owns only its level-two section (Steps, Changes), never the bound source file.
export function boardWithSection(body: string, heading: string, steps: string | null) {
  if (steps === null) return body
  const lines = body.split('\n')
  let fence = '', i = -1, end = lines.length
  for (const [n, line] of lines.entries()) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (run?.[1]?.startsWith(fence) && !run[2]?.trim()) fence = ''
      continue
    }
    if (run) { fence = run[1]!; continue }
    if (i < 0 && new RegExp(`^ {0,3}##\\s+${heading}(?:\\s+#+)?\\s*$`, 'i').test(line)) i = n
    else if (i >= 0 && /^ {0,3}#{1,2}\s/.test(line)) { end = n; break }
  }
  const section = steps ? [`## ${heading}`, steps, ''] : []
  if (i < 0) return steps ? `${body.trimEnd()}\n\n${section.join('\n')}` : body
  return [...lines.slice(0, i), ...section, ...lines.slice(end)].join('\n')
}
