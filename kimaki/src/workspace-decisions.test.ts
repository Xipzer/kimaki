// Fork: Decisions on the Kimaki side (workspace-decisions.ts).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'

import { decisionsMessage, decisionsTurn, readQuestionnaire } from './workspace-decisions.ts'
import { resolveItemFile } from './workspace-items.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decisions-'))
  fs.mkdirSync(path.join(dir, 'shots'))
  fs.writeFileSync(path.join(dir, 'shots', 'before.png'), PNG)
  return dir
}
const idOf = (c: object) => ('custom_id' in c ? c.custom_id : '')
const read = (dir: string, name: string, value: unknown, said = false) => {
  fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  return readQuestionnaire({ absolute: path.join(dir, name), said, pictures: 'inline', resolve: (file) => resolveItemFile({ directory: dir, file }) })
}

const form = {
  id: 'today', title: 'Needs you',
  items: [
    { id: 'accent', title: 'Colour picker: OK to land?', pictures: [{ file: 'shots/before.png', caption: 'Before' }], choices: [{ id: 'land', label: 'Looks right, land it', style: 'primary' }, { id: 'changes', label: 'I want changes' }] },
    { id: 'panels', title: 'Which side panels do you use?', multi: true, choices: [{ id: 'search', label: 'Search results' }, { id: 'inbox', label: 'Inbox' }], text: 'Anything else?' },
  ],
}

test('a questionnaire .json is read with its pictures inlined; other JSON stays a document; a near miss says why', async () => {
  const dir = folder()
  const read1 = await read(dir, 'needs.json', form)
  expect(read1).not.toBeInstanceOf(Error)
  const decisions = read1 as Exclude<typeof read1, Error | null>
  expect(decisions.items[0]!.pictures).toEqual([{ src: `data:image/png;base64,${PNG.toString('base64')}`, caption: 'Before' }])
  expect(decisions.items[1]).toMatchObject({ multi: true, text: 'Anything else?' })

  expect(await read(dir, 'data.json', { rows: [1, 2] })).toBeNull()
  expect(await read(dir, 'list.json', [1, 2])).toBeNull()
  // Only questionnaire fields and a list of items: meant as one, so a mistake is said, not published as a document.
  expect(String(await read(dir, 'typo.json', { ...form, items: [{ ...form.items[1], titel: 'x' }] }))).toMatch(/unknown field "titel"/)
  expect(String(await read(dir, 'bad.json', 'not json', true))).toMatch(/does not parse as JSON/)
  expect(String(await read(dir, 'out.json', { ...form, items: [{ ...form.items[0], pictures: [{ file: '../../etc/passwd' }] }] }))).toMatch(/item 1 picture 1/)
  expect(String(await read(dir, 'txt.json', { ...form, items: [{ ...form.items[0], pictures: [{ file: 'needs.json' }] }] }))).toMatch(/PNG, JPEG, GIF or WebP/)
})

test('a Send on the page becomes the answers turn: the lines for the person, then every item as data', () => {
  const items = [{ id: 'accent', title: 'Colour picker: OK to land?', state: 'answered', choices: [{ id: 'land', label: 'Looks right, land it' }] }, { id: 'panels', title: 'Which side panels do you use?', state: 'open' }]
  const turn = decisionsTurn({ form: 'today', answers: { accent: { choices: ['land'] } }, text: 'Answers to Needs you (1 answered, 1 left open)\n1. Colour picker: OK to land?: Looks right, land it', items })
  expect(turn).toBe(`Answers to Needs you (1 answered, 1 left open)\n1. Colour picker: OK to land?: Looks right, land it\n\n\`\`\`json\n${JSON.stringify({ decisions: 'today', items })}\n\`\`\``)
  expect(decisionsTurn({ answers: {} })).toBeNull()
  expect(decisionsTurn(null)).toBeNull()
})

test('on Discord: up to four items with choices are selects and Send; more, or a written question, is one Answer here button', async () => {
  const dir = folder()
  const decisions = (await read(dir, 'needs.json', form)) as Exclude<Awaited<ReturnType<typeof read>>, Error | null>
  const few = decisionsMessage({ item: 'needs-you', title: 'Needs you', v: 2, form: decisions })
  expect(few.content).toMatch(/^Workspace · Needs you · v2\n\n\*\*Needs you\*\*/)
  expect(few.content).toContain('Pick one: Looks right, land it / I want changes')
  expect(few.content).toContain('the Vocorum page does not show them as sent')
  const rows = few.components.map((row) => row.toJSON().components)
  expect(rows.map((row) => row.map(idOf))).toEqual([['dec:pick:needs-you:0'], ['dec:pick:needs-you:1'], ['dec:send:needs-you']])
  expect(rows[0]![0]).toMatchObject({ min_values: 0, max_values: 1, options: [{ value: 'land' }, { value: 'changes' }, { value: '__skip' }] })
  expect(rows[1]![0]).toMatchObject({ min_values: 0, max_values: 2 })
  expect(rows[2]![0]).toMatchObject({ label: 'Send all answers', style: 3 })

  const many = { ...decisions, items: [1, 2, 3, 4, 5].map((n) => ({ ...decisions.items[0]!, id: `q${n}`, pictures: [] })) }
  expect(decisionsMessage({ item: 'needs-you', title: 'Needs you', v: 1, form: many }).components.map((row) => row.toJSON().components.map(idOf))).toEqual([['dec:step:needs-you:0']])
  const written = { ...decisions, items: [{ id: 'why', title: 'Why?', pictures: [], choices: [], multi: false, text: 'Say why' }] }
  expect(decisionsMessage({ item: 'needs-you', title: 'Needs you', v: 1, form: written }).components.map((row) => row.toJSON().components.map(idOf))).toEqual([['dec:step:needs-you:0']])
})
