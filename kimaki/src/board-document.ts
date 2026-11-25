// Fork: the complete Board wire format. Only explicit public Markdown enters this file.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ConfigError } from './errors.ts'

export const BOARD_NAME = 'board.panel.md'
export const BOARD_LIMIT = 16 * 1024
export const boardError = (reason: string) => new ConfigError({ reason })

// A normal file share or prompt attachment must never register a panel as a side effect.
export function reservedBoardFile(files?: readonly { name: string }[]) {
  return files?.some(f => path.win32.basename(f.name).replace(/^\.+/, '').toLowerCase() === BOARD_NAME)
    ? boardError('board.panel.md is reserved. Use kimaki panel to publish a Board, or rename the ordinary attachment.') : null
}

// Refuse obvious credentials rather than sending even a masked original to Discord.
// This is a last line of defence; an explicit, author-curated public body is required.
const credential = /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[\w-]{20,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16}|(?:mfa\.[\w-]{40,}|[\w-]{22,30}\.[\w-]{6}\.[\w-]{24,})|(?:0x)?[\da-f]{64})\b|(?:\b(?:password|passwd|mnemonic|seed[_ -]?phrase|private[_ -]?key|[\w-]*(?:api[_-]?key|access[_-]?token|bot[_-]?token|client[_-]?secret))\s*[:=]\s*\S|\bAuthorization:\s*(?:Bearer|Bot|Basic)\s+\S)/i

export function publicBoardText(s: string) {
  // Match the hub's pre-storage masking too: never upload the original to the other transport.
  const maskedAtHub = /AIza[0-9A-Za-z_-]{35}|\b\d{8,10}:AA[A-Za-z0-9_-]{33}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|xox[baprs]-[\w-]{10,}|^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|SEED|MNEMONIC|PRIVATE)[A-Z0-9_]*[ \t]*=/im
  return !credential.test(s) && !maskedAtHub.test(s) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\uD800-\uDFFF]/u.test(s)
}

export function renderBoard(title: string, markdown: string, v: number) {
  // JSON-quoted strings are YAML scalars and match the hub's canonical attachment bytes.
  if (!title.trim() || title !== title.trim() || Buffer.byteLength(title) > 256 || /[\r\n\t\u0085\u2028\u2029]/.test(title)) return boardError('Use a single-line public title of at most 256 bytes.')
  if (!Number.isSafeInteger(v) || v < 1) return boardError('Invalid Board version.')
  const body = markdown.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!body.trim() || /^---(?:\n|$)/.test(body)) return boardError('Pass the public Markdown body without frontmatter. Kimaki writes the Board header.')
  if (!publicBoardText(title) || !publicBoardText(body)) return boardError('Board contains private credential material or invalid text. Publish a redacted summary.')
  const text = `---\npanel: board\ntitle: ${JSON.stringify(title)}\nv: ${v}\n---\n${body}\n`
  if (Buffer.byteLength(text) > BOARD_LIMIT) return boardError('Board exceeds 16 KiB including its UTF-8 header. Shorten the public document.')
  return { text, body, digest: crypto.createHash('sha256').update(JSON.stringify([title, body])).digest('hex') }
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
  const failed = () => boardError('Cannot publish this file. Use a regular UTF-8 Markdown file inside the registered project, at most 16 KiB.')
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

export function publicTodoSteps(input: unknown): string | null {
  if (!input || typeof input !== 'object' || !('todos' in input) || !Array.isArray(input.todos) || input.todos.length > 128) return null
  const lines: string[] = []
  for (const todo of input.todos) {
    if (!todo || typeof todo !== 'object' || typeof todo.content !== 'string' || !todo.content.trim() || todo.content.length > 512 || /[\r\n]/.test(todo.content) || !publicBoardText(todo.content)) return null
    const mark = ({ pending: ' ', in_progress: ' ', completed: 'x', cancelled: '-' } as Record<string, string>)[String(todo.status)]
    if (typeof mark !== 'string') return null
    lines.push(`- [${mark}] ${todo.content.trim()}${todo.status === 'in_progress' ? ' (in progress)' : ''}`)
  }
  return lines.join('\n')
}

export function boardWithSteps(body: string, steps: string | null) {
  if (steps === null) return body
  // On opt-in Kimaki owns only the level-two Steps section, never the bound source file.
  const lines = body.split('\n')
  let fence = '', i = -1, end = lines.length
  for (const [n, line] of lines.entries()) {
    const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (run?.[1]?.startsWith(fence) && !run[2]?.trim()) fence = ''
      continue
    }
    if (run) { fence = run[1]!; continue }
    if (i < 0 && /^ {0,3}##\s+Steps(?:\s+#+)?\s*$/i.test(line)) i = n
    else if (i >= 0 && /^ {0,3}#{1,2}\s/.test(line)) { end = n; break }
  }
  const section = steps ? ['## Steps', steps, ''] : []
  if (i < 0) return steps ? `${body.trimEnd()}\n\n${section.join('\n')}` : body
  return [...lines.slice(0, i), ...section, ...lines.slice(end)].join('\n')
}
