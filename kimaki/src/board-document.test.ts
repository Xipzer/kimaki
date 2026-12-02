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
  expect(Buffer.byteLength(full.text)).toBe(BOARD_LIMIT)
  expect(renderBoard(title, body+'a', 9)).toBeInstanceOf(Error)
  expect(renderBoard(title, body, 10)).toBeInstanceOf(Error)
  expect(renderBoard('bad\ntitle', 'body', 1)).toBeInstanceOf(Error)
  expect(renderBoard('Notes', '---\nv: 90\n---\nwrong', 1)).toBeInstanceOf(Error)
  expect(renderBoard('Notes', 'API_TOKEN='+'invented', 1)).toMatchObject({ body: 'API_TOKEN=[redacted]' })
  expect(renderBoard('API_TOKEN='+'invented', 'body', 1)).toBeInstanceOf(Error)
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
  expect(boardWithSteps(body, publicTodoSteps({ todos }))).toBe('## Now\nReady\n\n## Steps\n```board:steps\n{"id":"steps","items":[{"label":"Label pots","outcome":"done"}]}\n```\n\n## Facts\nCount: 2')
  const many = [{ content: 'Write it', status: 'in_progress' }, { content: 'Check it', status: 'in_progress' }, { content: 'Ship it', status: 'pending' }]
  expect(publicTodoSteps({ todos: many })).toBe('```board:steps\n{"id":"steps","items":[{"label":"Write it","outcome":"running","active":true},{"label":"Check it","outcome":"running"},{"label":"Ship it","outcome":"pending"}]}\n```')
  const long = Array.from({ length: 45 }, (_, i) => ({ content: `Step ${i}`, status: i < 10 ? 'completed' : 'pending' }))
  const kept = JSON.parse(publicTodoSteps({ todos: long })!.split('\n')[1]!).items as Array<{ label: string }>
  expect([kept.length, kept[0]!.label]).toEqual([40, 'Step 5'])
  expect(publicTodoSteps({ todos: [...todos, { content: 'Password: fixture', status: 'pending' }] })).toBeNull()
  expect(boardWithSteps(body, null)).toBe(body)
})

test('typed blocks are written in the hub canonical form; a bad block stays text and is reported', () => {
  const body = ['## Checks', '```board:status', '{ "items": [ { "label": "Typecheck", "value": 1, "tone": "ok" } ] }', '```', '', '```board:status', '{"items":[],"colour":"red"}', '```', '', '```board:nope', '{}', '```'].join('\n')
  const doc = renderBoard('Blocks', body, 1)
  if (doc instanceof Error) throw doc
  expect(doc.body).toBe(['## Checks', '```board:status', '{"items":[{"label":"Typecheck","value":"1","tone":"ok"}]}', '```', '', '```board:status', '{"items":[],"colour":"red"}', '```', '', '```board:nope', '{}', '```'].join('\n'))
  expect(doc.notes).toEqual([
    'Block 2 (board:status) is shown as text: The status block did not validate: status has an unknown field "colour".',
    'Block 3 (board:nope) is shown as text: Unknown block "nope".',
  ])
  // Preparing again changes nothing, so the owner and its peers compute the same digest.
  expect(renderBoard('Blocks', doc.body, 1)).toMatchObject({ body: doc.body, digest: doc.digest })
})

test('a secret in one block redacts that block and never refuses the Board', () => {
  const log = '```board:log\n' + JSON.stringify({ id: 'build', lines: ['compiled', 'export API_TOKEN=fixture-not-real', 'done'] }) + '\n```'
  const diff = '```board:diff\n' + JSON.stringify({ path: 'a.ts', patch: '@@ -1 +1 @@\n-old\n+const key = "' + 'sk-' + 'x'.repeat(24) + '"' }) + '\n```'
  const escaped = '```board:status\n{"items":[{"label":"Key","value":"\\u0041KIA' + 'A'.repeat(16) + '"}]}\n```'
  const doc = renderBoard('Secrets', `## Now\nBuilding\n${log}\n${diff}\n${escaped}`, 1)
  if (doc instanceof Error) throw doc
  expect(doc.body).toContain('{"id":"build","redacted":true,"lines":["compiled","export API_TOKEN=[redacted]","done"]}')
  expect(doc.body).toContain('"patch":"@@ -1 +1 @@\\n-old\\n+const key = \\"[redacted]\\""')
  expect(doc.body).toContain('{"redacted":true,"items":[{"label":"Key","value":"[redacted]"}]}')
  expect(doc.notes).toEqual([1, 2, 3].map((n) => `Block ${n} (board:${['log', 'diff', 'status'][n - 1]}) had a secret; that part shows as [redacted].`))
  // Prose keeps its words: only the value goes, and values that cannot be secrets stay.
  expect(renderBoard('Secrets', 'Password: fixture-value and max_tokens=4096', 1)).toMatchObject({ body: 'Password: [redacted] and max_tokens=4096', notes: ['Some text had a secret; it shows as [redacted].'] })
})

test('only 200 blocks draw and ids are unique, in the hub order', () => {
  const block = (id: string) => '```board:status\n{"id":"' + id + '","items":[{"label":"a","value":"b"}]}\n```'
  const doc = renderBoard('Many', [block('same'), block('same'), ...Array.from({ length: 200 }, (_, i) => block(`b${i}`))].join('\n'), 1)
  if (doc instanceof Error) throw doc
  expect(doc.notes).toEqual(['Block 2 (board:status) is shown as text: Another block already uses id "same".', 'Block 202 (board:status) is shown as text: Only 200 blocks are drawn per board.'])
})

test('a long padded line is checked in linear time', () => {
  const started = Date.now()
  expect(renderBoard('Padded', 'x' + ' '.repeat(60_000) + 'y', 1)).not.toBeInstanceOf(Error)
  expect(Date.now() - started).toBeLessThan(500)
})
