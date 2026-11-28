import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

import { changeBlocks } from './board-changes.ts'
import { renderBoard } from './board-document.ts'

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-changes-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  git('init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(dir, 'keep.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(dir, 'old-name.ts'), 'export const moved = true\nexport const same = 1\n')
  fs.writeFileSync(path.join(dir, 'gone.ts'), 'x\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  return { dir, git }
}

test('changes become one files block and small public diff blocks', async () => {
  const { dir, git } = repo()
  try {
    expect(await changeBlocks(dir, 8192)).toBe('')
    fs.writeFileSync(path.join(dir, 'keep.ts'), 'export const a = 2\n')
    git('mv', 'old-name.ts', 'new-name.ts')
    fs.rmSync(path.join(dir, 'gone.ts'))
    fs.writeFileSync(path.join(dir, 'added.ts'), 'export const b = 1\n')
    fs.writeFileSync(path.join(dir, '.env'), 'API_TOKEN=fixture-not-real\n')
    const blocks = await changeBlocks(dir, 8192)
    expect(blocks?.split('\n')).toMatchInlineSnapshot(`
      [
        "\`\`\`board:files",
        "{"id":"changes","items":[{"path":"gone.ts","change":"D","add":0,"del":1},{"path":"keep.ts","change":"M","add":1,"del":1},{"path":"new-name.ts","change":"R","from":"old-name.ts","add":0,"del":0},{"path":".env","change":"A"},{"path":"added.ts","change":"A"}]}",
        "\`\`\`",
        "\`\`\`board:diff",
        "{"id":"diff-1","path":"added.ts","patch":"@@ -0,0 +1 @@\\n+export const b = 1"}",
        "\`\`\`",
        "\`\`\`board:diff",
        "{"id":"diff-2","path":"keep.ts","patch":"@@ -1 +1 @@\\n-export const a = 1\\n+export const a = 2","add":1,"del":1}",
        "\`\`\`",
      ]
    `)
    // The blocks publish as they are: canonical, valid, and no notes.
    const doc = renderBoard('Changes', `## Changes\n${blocks}`, 1)
    if (doc instanceof Error) throw doc
    expect([doc.notes, doc.body]).toEqual([[], `## Changes\n${blocks}`])
    // A tight budget keeps the files list and drops patches first.
    const filesOnly = Buffer.byteLength(blocks!.split('\n').slice(0, 3).join('\n'))
    const tight = await changeBlocks(dir, filesOnly + 20)
    expect(tight?.startsWith('```board:files')).toBe(true)
    expect(tight).not.toContain('board:diff')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a project that is not a git checkout leaves the section alone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-nogit-'))
  try {
    expect(await changeBlocks(dir, 8192)).toBeNull()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
