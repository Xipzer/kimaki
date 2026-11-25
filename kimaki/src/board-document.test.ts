import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { BOARD_LIMIT, boardWithSteps, publicTodoSteps, readBoardFile, renderBoard } from './board-document.ts'

test('exact completed attachment limit in UTF-8, including quoted title, version digits and final LF', () => {
  const title = 'Sample: "field" 🪴'
  const base = renderBoard(title, 'a', 9)
  if (base instanceof Error) throw base
  const n = BOARD_LIMIT - Buffer.byteLength(base.text)
  const body = 'a' + 'é'.repeat(Math.floor(n / 2)) + 'x'.repeat(n % 2)
  const full = renderBoard(title, body, 9)
  if (full instanceof Error) throw full
  expect(Buffer.byteLength(full.text)).toBe(16_384)
  expect(renderBoard(title, body+'a', 9)).toBeInstanceOf(Error)
  expect(renderBoard(title, body, 10)).toBeInstanceOf(Error)
  expect(renderBoard('bad\ntitle', 'body', 1)).toBeInstanceOf(Error)
  expect(renderBoard('Notes', '---\nv: 90\n---\nwrong', 1)).toBeInstanceOf(Error)
  expect(renderBoard('Notes', 'API_TOKEN='+'invented', 1)).toBeInstanceOf(Error)
  expect(renderBoard('Notes', '\udb00', 1)).toBeInstanceOf(Error)
})

test('only a bounded, visible, single-link UTF-8 file in the project may be read, even after swaps', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'board-path-'))
  try {
    const root = path.join(temp, 'project'), notes = path.join(root, 'notes'), file = path.join(notes, 'brief.md'), other = path.join(temp, 'other.md')
    await fs.mkdir(notes, { recursive: true }); await fs.writeFile(file, 'Public'); await fs.writeFile(other, 'Other fixture')
    expect(await readBoardFile(root, 'notes/brief.md')).toMatchObject({ body: 'Public' })
    for (const name of ['../other.md', other, 'C:\\other.md', '.env.md', '.hidden/brief.md', 'id_ed25519.md', 'wallet.json.md', 'secrets/brief.md', 'public.pem.md', 'readme.txt', 'https://example.invalid/file.md']) {
      expect(await readBoardFile(root, name)).toBeInstanceOf(Error)
    }
    await fs.unlink(file); await fs.symlink(other, file)
    expect(await readBoardFile(root, 'notes/brief.md')).toBeInstanceOf(Error)
    await fs.unlink(file); await fs.link(other, file)
    expect(await readBoardFile(root, 'notes/brief.md')).toBeInstanceOf(Error)
    await fs.unlink(file); await fs.writeFile(file, Buffer.from([0xff, 0xff]))
    expect(await readBoardFile(root, 'notes/brief.md')).toBeInstanceOf(Error)
    await fs.writeFile(file, Buffer.alloc(BOARD_LIMIT+1, 0x61))
    expect(await readBoardFile(root, 'notes/brief.md')).toBeInstanceOf(Error)
    await fs.rename(notes, path.join(temp, 'moved')); await fs.symlink(path.join(temp, 'moved'), notes)
    expect(await readBoardFile(root, 'notes/brief.md')).toBeInstanceOf(Error)
  } finally { await fs.rm(temp, { force: true, recursive: true }) }
})

test('Steps accepts only the whole public todo list and leaves other sections alone', () => {
  const body = '## Now\nReady\n\n## Steps\nold\n\n## Facts\nCount: 2'
  const todos = [{ content: 'Label pots', status: 'completed', priority: 'high', extra: 'omitted' }]
  expect(boardWithSteps(body, publicTodoSteps({ todos }))).toBe('## Now\nReady\n\n## Steps\n- [x] Label pots\n\n## Facts\nCount: 2')
  expect(publicTodoSteps({ todos: [...todos, { content: 'Password: fixture', status: 'pending' }] })).toBeNull()
  expect(boardWithSteps(body, null)).toBe(body)
})
