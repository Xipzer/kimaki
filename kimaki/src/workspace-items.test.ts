// Fork: which files may become a Workspace item, and the read that finds a secret before anything is sent.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'

import { inspectFile, resolveItemFile, scannable } from './workspace-items.ts'
import { maskSecrets, secretMap } from './secret-mask.ts'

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

test('embedded pictures are not scanned for secrets: a key-like run inside base64 passes, the same text outside does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'))
  const key = ['AKIA', '0123456789QRSTUV'].join('')
  const picture = `data:image/jpeg;base64,${'A'.repeat(2000)}${key}${'B'.repeat(2000)}`
  fs.writeFileSync(path.join(dir, 'page.html'), `<img src="${picture}">`)
  expect((await inspectFile({ absolute: path.join(dir, 'page.html'), text: true })).secret).toBe(false)
  fs.writeFileSync(path.join(dir, 'leak.html'), `<img src="${picture}"><p>${key}</p>`)
  expect((await inspectFile({ absolute: path.join(dir, 'leak.html'), text: true })).secret).toBe(true)
  // A run cut by a piece boundary: the next piece starts inside it.
  expect(scannable(`${'A'.repeat(300)}${key}${'B'.repeat(300)}" alt="x">`, true).text).toBe('" alt="x">')
  expect(scannable(`${key} rest`).text).toBe(`${key} rest`)
  // As the hub: a bare base64 run of 1 KB or more with + or / is data; a base64url run (no + or /) is still read.
  expect(scannable(`x = "${'Ab+/'.repeat(200)}${key}${'Ab+/'.repeat(200)}"`).text).toBe('x = ""')
  const url = `${'A_b-'.repeat(200)}${key}${'A_b-'.repeat(200)}`
  expect(scannable(`x = "${url}"`).text).toBe(`x = "${url}"`)
  expect(scannable(`<img src="data:image/png;base64,${'A'.repeat(10)}`).open).toBe(32)
  // A picture larger than a scan piece, with a key-like run past the first piece.
  const huge = `<img src="data:image/png;base64,${'A'.repeat(4 * 1024 * 1024)}${key}${'A'.repeat(1000)}">`
  fs.writeFileSync(path.join(dir, 'huge.html'), huge)
  expect((await inspectFile({ absolute: path.join(dir, 'huge.html'), text: true })).secret).toBe(false)
})

test('a vault value inside an embedded picture is left as it is, so the picture is not broken; outside it is masked', () => {
  const values = secretMap({ TOKEN: 'Zx9q' })
  const picture = `data:image/png;base64,${'A'.repeat(3000)}Zx9q${'A'.repeat(3000)}`
  expect(maskSecrets(`{"src":"${picture}","note":"Zx9q"}`, values)).toBe(`{"src":"${picture}","note":"[secret: TOKEN]"}`)
})

test('the shared masker leaves an inlined picture unread: a Google key shape inside a GIF data: URL is not a secret, beside it it is', async () => {
  const { maskSecrets: maskBoard } = await import('./board-mask.ts')
  const shape = ['AIza', 'B'.repeat(35)].join('')
  const gif = `data:image/gif;base64,R0lGODlh${'Q+/w'.repeat(400)}${shape}${'Q+/w'.repeat(400)}`
  const page = `<img src="${gif}">`
  expect(maskBoard(page)).toBe(page)
  expect(maskBoard(`${page}<p>${shape}</p>`)).not.toContain(`<p>${shape}</p>`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gif-'))
  fs.writeFileSync(path.join(dir, 'briefing.html'), page)
  expect((await inspectFile({ absolute: path.join(dir, 'briefing.html'), text: true })).secret).toBe(false)
})
