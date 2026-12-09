// Fork: Briefing on the Kimaki side (workspace-briefing.ts).
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

import { briefingMessage, briefingTurn, readBriefing } from './workspace-briefing.ts'
import { resolveItemFile } from './workspace-items.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const idOf = (c: object) => ('custom_id' in c ? c.custom_id : '')

function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-'))
  fs.mkdirSync(path.join(dir, 'shots'))
  fs.writeFileSync(path.join(dir, 'shots', 'before.png'), PNG)
  return dir
}
const read = (dir: string, name: string, value: unknown, said = false) => {
  fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  return readBriefing({ absolute: path.join(dir, name), said, pictures: 'inline', resolve: (file) => resolveItemFile({ directory: dir, file }) })
}

const brief = {
  title: 'Needs you',
  sections: [{ title: 'Decide', items: [
    { id: 'accent', title: 'Colour picker: OK to land?', pairs: [[{ path: 'shots/before.png', caption: 'Before' }, { file: 'shots/before.png', caption: 'After' }]], choices: [{ label: 'Looks right, land it', primary: true }, { label: 'I want changes' }] },
    { id: 'panels', title: 'Which side panels do you use?', multi: ['Search results', 'Inbox'] },
  ] }],
}

test('a Briefing .json is read with its pictures inlined (path or file); other JSON stays a document; a near miss says why', async () => {
  const dir = folder()
  const read1 = await read(dir, 'needs.json', brief)
  expect(read1).not.toBeInstanceOf(Error)
  const b = read1 as Exclude<typeof read1, Error | null>
  expect(b.id).toBe('briefing')
  expect(b.sections[0]!.items[0]!.pairs[0]).toEqual([{ src: `data:image/png;base64,${PNG.toString('base64')}`, caption: 'Before' }, { src: `data:image/png;base64,${PNG.toString('base64')}`, caption: 'After' }])
  expect(await read(dir, 'data.json', { rows: [1, 2] })).toBeNull()
  expect(String(await read(dir, 'typo.json', { ...brief, sections: [{ title: 'x', items: [{ id: 'a', titel: 'x' }] }] }))).toMatch(/unknown field "titel"/)
  expect(String(await read(dir, 'bad.json', 'not json', true))).toMatch(/does not parse as JSON/)
  expect(String(await read(dir, 'out.json', { ...brief, sections: [{ title: 'x', items: [{ id: 'a', title: 'x', pictures: [{ path: '../../etc/passwd' }] }] }] }))).toMatch(/section 1 item 1 picture 1/)
})

test('a Send on the page becomes the turn a briefing.py page gives: the lines, then the answers line', () => {
  const answers = [{ id: 'accent', title: 'Colour picker: OK to land?', state: 'answered', answer: 'Looks right, land it' }, { id: 'panels', title: 'Which side panels do you use?', state: 'open', answer: null }]
  expect(briefingTurn('needs-you', { briefing: 'briefing', picks: {}, answers, text: 'Answers to Needs you (1 answered, 1 left open)' }))
    .toBe(`Answers to Needs you (1 answered, 1 left open)\n\nWorkspace needs-you: answers ${JSON.stringify({ answers })}`)
  expect(briefingTurn('x', { answers: [] })).toBeNull()
})

test('on Discord: up to four asks of one choice or boxes are selects and Send; more, or a written ask, is one Answer here button', async () => {
  const dir = folder()
  const b = (await read(dir, 'needs.json', brief)) as Exclude<Awaited<ReturnType<typeof read>>, Error | null>
  const few = briefingMessage({ item: 'needs-you', title: 'Needs you', v: 2, form: b })
  expect(few.content).toMatch(/^Workspace · Needs you · v2\n\n\*\*Needs you\*\*/)
  expect(few.content).toContain('the Vocorum page does not show them as sent')
  const rows = few.components.map((r) => r.toJSON().components)
  expect(rows.map((r) => r.map(idOf))).toEqual([['brief:pick:needs-you:0'], ['brief:pick:needs-you:1'], ['brief:send:needs-you']])
  expect(rows[0]![0]).toMatchObject({ min_values: 0, max_values: 1, options: [{ value: 'c0' }, { value: 'c1' }, { value: '__skip' }] })
  expect(rows[1]![0]).toMatchObject({ min_values: 0, max_values: 2, options: [{ value: 'm0' }, { value: 'm1' }] })
  const written = { ...b, sections: [{ ...b.sections[0]!, items: [{ ...b.sections[0]!.items[1]!, free: true }] }] }
  expect(briefingMessage({ item: 'needs-you', title: 'x', v: 1, form: written }).components.map((r) => r.toJSON().components.map(idOf))).toEqual([['brief:step:needs-you:0']])
  const status = { ...b, sections: [{ title: 'Landed', submit_here: false, items: [{ ...b.sections[0]!.items[0]!, choices: [] }] }] }
  expect(briefingMessage({ item: 'needs-you', title: 'x', v: 1, form: status }).components).toEqual([])
})

test('a GIF is carried as it is (it keeps moving), not made into a still', async () => {
  const dir = folder()
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(3000, 7)])
  fs.writeFileSync(path.join(dir, 'shots', 'moving.gif'), gif)
  const b = await read(dir, 'gif.json', { title: 'G', sections: [{ title: 'S', items: [{ id: 'g', title: 'Moving', pictures: [{ path: 'shots/moving.gif', caption: 'Live' }] }] }] })
  expect((b as Exclude<typeof b, Error | null>).sections[0]!.items[0]!.pictures).toEqual([{ src: `data:image/gif;base64,${gif.toString('base64')}`, caption: 'Live' }])
})

test('a picture too large is made smaller at the largest side that fits: 2400, then 2000, then 1600', async () => {
  const dir = folder()
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  // A stand-in ImageMagick: too large at 2400, small enough at 2000; it notes each size asked.
  fs.writeFileSync(path.join(bin, 'convert'), `#!/bin/sh\nfor a in "$@"; do last="$a"; case "$a" in *x*'>') size="$a";; esac; done\necho "$size" >> "${dir}/asked"\nif [ "$size" = "2400x2400>" ]; then head -c 7000000 /dev/zero > "$last"; else printf 'small-jpeg' > "$last"; fi\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'shots', 'huge.png'), Buffer.alloc(7 * 1024 * 1024, 1))
  const before = process.env['PATH']
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    const b = await read(dir, 'huge.json', { title: 'H', sections: [{ title: 'S', items: [{ id: 'h', title: 'Huge', pictures: [{ path: 'shots/huge.png' }] }] }] })
    expect((b as Exclude<typeof b, Error | null>).sections[0]!.items[0]!.pictures).toEqual([{ src: `data:image/jpeg;base64,${Buffer.from('small-jpeg').toString('base64')}` }])
    expect(fs.readFileSync(path.join(dir, 'asked'), 'utf8').trim().split('\n')).toEqual(['2400x2400>', '2000x2000>'])
  } finally {
    process.env['PATH'] = before
  }
})

const pillow = (() => {
  try {
    return spawnSync('python3', ['-c', 'import PIL'], { timeout: 10_000 }).status === 0
  } catch {
    return false
  }
})()
test.skipIf(!pillow)('with no ImageMagick, Pillow makes a real oversized picture fit, at 2400 px on its long side', async () => {
  const dir = folder()
  // Noise does not compress: 3000x2000 of it is far over the limit as a PNG.
  execFileSync('python3', ['-c', 'import os,sys\nfrom PIL import Image\nImage.frombytes("RGB",(3000,2000),os.urandom(3000*2000*3)).save(sys.argv[1])', path.join(dir, 'shots', 'noise.png')])
  expect(fs.statSync(path.join(dir, 'shots', 'noise.png')).size).toBeGreaterThan(8 * 1024 * 1024)
  const before = process.env['PATH']
  process.env['PATH'] = '/usr/bin:/bin'
  try {
    const b = await read(dir, 'noise.json', { title: 'N', sections: [{ title: 'S', items: [{ id: 'n', title: 'Noise', pictures: [{ path: 'shots/noise.png' }] }] }] })
    expect(b).not.toBeInstanceOf(Error)
    const src = (b as Exclude<typeof b, Error | null>).sections[0]!.items[0]!.pictures[0]!.src
    expect(src.startsWith('data:image/jpeg;base64,')).toBe(true)
    const jpeg = Buffer.from(src.slice(23), 'base64')
    // The JPEG's own size (SOF0 marker): the long side is as large as still fits.
    const at = jpeg.indexOf(Buffer.from([0xff, 0xc0]))
    expect([jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)]).toEqual([2400, 1600])
  } finally {
    process.env['PATH'] = before
  }
})
