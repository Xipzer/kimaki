// Fork: which files may become a Workspace item, and the read that finds a secret before anything is sent.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { inspectFile, resolveItemFile } from './workspace-items.ts'

const dirs: string[] = []
const temp = (prefix: string) => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
// Not a literal, so no scanner takes this test for a leak.
const fakeKey = ['sk', 'ant', 'a'.repeat(32)].join('-')

test('a file inside the session folder or the temp folder is taken; a link out, a hidden folder and other types are not', async () => {
  const outside = temp('ws-outside-')
  // A session folder that is not under the temp folder, as a real project is.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ws-items-test-')))
  dirs.push(directory)
  fs.mkdirSync(path.join(directory, 'out'))
  fs.mkdirSync(path.join(directory, '.secret'))
  fs.writeFileSync(path.join(directory, 'out', 'dash.html'), '<h1>ok</h1>')
  fs.writeFileSync(path.join(directory, '.secret', 'page.html'), '<h1>no</h1>')
  fs.writeFileSync(path.join(directory, 'empty.md'), '')
  fs.writeFileSync(path.join(directory, 'run.sh'), 'echo')
  fs.writeFileSync(path.join(outside, 'report.pdf'), '%PDF-1.7')
  fs.mkdirSync(path.join(os.homedir(), '.ws-items-elsewhere'), { recursive: true })
  dirs.push(path.join(os.homedir(), '.ws-items-elsewhere'))
  fs.writeFileSync(path.join(os.homedir(), '.ws-items-elsewhere', 'notes.md'), '# private')
  fs.symlinkSync(path.join(os.homedir(), '.ws-items-elsewhere', 'notes.md'), path.join(directory, 'link.md'))

  expect(await resolveItemFile({ directory, file: 'out/dash.html' })).toEqual({ absolute: path.join(directory, 'out', 'dash.html'), type: 'text/html', size: 11 })
  // The temp folder, by its full path: where agents write what they build.
  expect(await resolveItemFile({ directory, file: path.join(outside, 'report.pdf') })).toMatchObject({ type: 'application/pdf' })
  for (const file of ['link.md', '.secret/page.html', '../' + path.basename(directory) + '/../.ws-items-elsewhere/notes.md', 'missing.md']) {
    expect(await resolveItemFile({ directory, file }), file).toMatchObject({ message: expect.stringContaining('Cannot publish this file') })
  }
  expect(await resolveItemFile({ directory, file: 'empty.md' })).toMatchObject({ message: expect.stringContaining('empty') })
  expect(await resolveItemFile({ directory, file: 'run.sh' })).toMatchObject({ message: expect.stringContaining('A Workspace item is one of') })
})

test('the digest is of the whole file, and a secret is found also across the pieces of a large one', async () => {
  const dir = temp('ws-inspect-')
  const small = path.join(dir, 'page.html')
  fs.writeFileSync(small, '<p>hello</p>')
  expect(await inspectFile({ absolute: small, text: true })).toEqual({ digest: crypto.createHash('sha256').update('<p>hello</p>').digest('hex'), secret: false })
  fs.writeFileSync(small, `<script>const key = "${fakeKey}"</script>`)
  expect((await inspectFile({ absolute: small, text: true })).secret).toBe(true)
  // Not text (an image, a PDF): bytes are not read as words.
  expect((await inspectFile({ absolute: small, text: false })).secret).toBe(false)

  // 9 MiB of filler with the key across the first 4 MiB boundary: three pieces, one overlap each.
  const piece = 4 * 1024 * 1024
  const head = 'x'.repeat(piece - 10)
  const big = path.join(dir, 'data.csv')
  const content = head + fakeKey + '\n' + 'y'.repeat(5 * 1024 * 1024)
  fs.writeFileSync(big, content)
  expect(await inspectFile({ absolute: big, text: true })).toEqual({ digest: crypto.createHash('sha256').update(content).digest('hex'), secret: true })
  const clean = 'z,'.repeat(4_700_000)
  fs.writeFileSync(big, clean)
  expect(await inspectFile({ absolute: big, text: true })).toEqual({ digest: crypto.createHash('sha256').update(clean).digest('hex'), secret: false })
})
