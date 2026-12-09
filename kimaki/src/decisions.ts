// Fork: copied unchanged from Vocorum src/decisions.ts (81cf540e, branch lane/decisions), the one model of
// Decisions (Vocorum docs/decisions.md). Keep it identical so Kimaki, the hub and the app agree.

// Decisions: many choices for the person gathered into one questionnaire that they step through
// and send in one go (docs/decisions.md). This file is the one model for every side: the hub
// checks a questionnaire and the answers sent to it, the app checks what a page sends and words
// the answers, the Workspace kit draws it in a page (web/workspace-kit/v2/decisions.js is this
// file with its types taken out, by scripts/kit-decisions.mjs), and Kimaki copies it to word the
// turn the agent gets and the Discord copy. Keep it free of imports and of TypeScript that does
// more than describe types, so the kit's copy is this file minus its types.

export type Style = 'primary' | 'secondary' | 'danger'
export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'accent'
export type Choice = { id: string; label: string; style: Style; detail?: string }
export type Picture = { src: string; caption?: string }
export type Item = { id: string; title: string; why?: string; badge?: string; tone?: Tone; pictures: Picture[]; choices: Choice[]; multi: boolean; text?: string }
export type Decisions = { id: string; title?: string; intro?: string; send?: string; items: Item[] }
// One item's answer: skipped, or the chosen ids (one unless the item is multi) and/or a note.
export type Answer = { skip: true } | { choices: string[]; text?: string }
export type Answers = Record<string, Answer>
export type Sent = { v: number; at: string; answers: Answers; user?: string }

// Said wherever an earlier version of a page or board shows controls that cannot answer: only the
// newest version may ask its agent.
export const NEWEST_ONLY = 'Answers go from the newest version'

export const DECISIONS_CAPS = {
  items: 60, choices: 12, pictures: 6, title: 160, why: 1200, badge: 40, label: 80, detail: 160,
  caption: 160, intro: 1200, send: 40, text: 80, answer: 2000, picture: 8 * 1024 * 1024,
} as const

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
// C0/C1 controls (newlines are allowed where a field says so) and bidirectional overrides.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/
const PICTURE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/
const STYLES: readonly Style[] = ['primary', 'secondary', 'danger']
const TONES: readonly Tone[] = ['ok', 'warn', 'bad', 'info', 'accent']

class Invalid extends Error {}
const fail = (why: string): never => {
  throw new Invalid(why)
}
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

function only(v: Obj, name: string, allowed: readonly string[]) {
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${name} has an unknown field "${key.slice(0, 24)}"`)
}
function text(v: unknown, max: number, name: string, lines = false): string {
  if (typeof v !== 'string') return fail(`${name} must be text`)
  const s = v.replace(/\r\n?/g, '\n').trim()
  if (!s) return fail(`${name} is empty`)
  if (s.length > max) return fail(`${name} is longer than ${max} characters`)
  if (CONTROL.test(s) || (!lines && s.includes('\n'))) return fail(`${name} must be ${lines ? 'text' : 'one line'} without control characters`)
  return s
}
const opt = (v: unknown, max: number, name: string, lines = false) => (v === undefined ? undefined : text(v, max, name, lines))
function id(v: unknown, name: string): string {
  if (typeof v !== 'string' || !ID.test(v)) return fail(`${name} must be 1 to 32 letters, digits, - or _, starting with a letter or a digit`)
  return v
}
function list(v: unknown, max: number, name: string, min = 0): unknown[] {
  if (v === undefined && min === 0) return []
  if (!Array.isArray(v)) return fail(`${name} must be a list`)
  if (v.length < min || v.length > max) return fail(`${name} must have ${min} to ${max} entries`)
  return v
}
// Drop undefined fields so what is kept has only what was given.
function clean<T extends Obj>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return o
}

function checkItem(v: unknown, n: number): Item {
  const where = `item ${n}`
  if (!isObj(v)) return fail(`${where} must be an object`)
  only(v, where, ['id', 'title', 'why', 'badge', 'tone', 'pictures', 'choices', 'multi', 'text'])
  const seen = new Set<string>()
  const choices = list(v.choices, DECISIONS_CAPS.choices, `${where} choices`).map((c, i): Choice => {
    if (!isObj(c)) return fail(`${where} choice ${i + 1} must be an object`)
    only(c, `${where} choice ${i + 1}`, ['id', 'label', 'style', 'detail'])
    const cid = id(c.id, `${where} choice ${i + 1} id`)
    if (seen.has(cid)) fail(`${where} has two choices with id "${cid}"`)
    seen.add(cid)
    const style = c.style === undefined ? 'secondary' : (STYLES as readonly unknown[]).includes(c.style) ? (c.style as Style) : fail(`${where} choice ${i + 1} style must be one of ${STYLES.join(', ')}`)
    return clean({ id: cid, label: text(c.label, DECISIONS_CAPS.label, `${where} choice ${i + 1} label`), style, detail: opt(c.detail, DECISIONS_CAPS.detail, `${where} choice ${i + 1} detail`) })
  })
  const pictures = list(v.pictures, DECISIONS_CAPS.pictures, `${where} pictures`).map((p, i): Picture => {
    if (!isObj(p)) return fail(`${where} picture ${i + 1} must be an object`)
    only(p, `${where} picture ${i + 1}`, ['src', 'caption'])
    if (typeof p.src !== 'string' || p.src.length > DECISIONS_CAPS.picture || !PICTURE.test(p.src)) fail(`${where} picture ${i + 1} src must be a PNG, JPEG, GIF or WebP data: URL of at most 8 MiB`)
    return clean({ src: p.src as string, caption: opt(p.caption, DECISIONS_CAPS.caption, `${where} picture ${i + 1} caption`) })
  })
  if (v.multi !== undefined && typeof v.multi !== 'boolean') fail(`${where} multi must be true or false`)
  const note = opt(v.text, DECISIONS_CAPS.text, `${where} text`)
  if (!choices.length && note === undefined) fail(`${where} needs choices, a text field, or both`)
  const tone = v.tone === undefined ? undefined : (TONES as readonly unknown[]).includes(v.tone) ? (v.tone as Tone) : fail(`${where} tone must be one of ${TONES.join(', ')}`)
  return clean({
    id: id(v.id, `${where} id`), title: text(v.title, DECISIONS_CAPS.title, `${where} title`), why: opt(v.why, DECISIONS_CAPS.why, `${where} why`, true),
    badge: opt(v.badge, DECISIONS_CAPS.badge, `${where} badge`), tone, pictures, choices, multi: v.multi === true, text: note,
  })
}

/** A questionnaire as sent (parsed JSON), checked; `{ invalid }` says why it is not one. */
export function checkDecisions(value: unknown): { decisions: Decisions } | { invalid: string } {
  try {
    if (!isObj(value)) return fail('a questionnaire is a JSON object')
    only(value, 'the questionnaire', ['id', 'title', 'intro', 'send', 'items'])
    const items = list(value.items, DECISIONS_CAPS.items, 'items', 1).map((x, i) => checkItem(x, i + 1))
    const ids = new Set<string>()
    for (const item of items) {
      if (ids.has(item.id)) fail(`two items have id "${item.id}"`)
      ids.add(item.id)
    }
    return { decisions: clean({ id: id(value.id, 'id'), title: opt(value.title, DECISIONS_CAPS.title, 'title'), intro: opt(value.intro, DECISIONS_CAPS.intro, 'intro', true), send: opt(value.send, DECISIONS_CAPS.send, 'send'), items }) }
  } catch (error) {
    if (error instanceof Invalid) return { invalid: `The questionnaire did not validate: ${error.message}` }
    throw error
  }
}

const isSkip = (a: Answer): a is { skip: true } => 'skip' in a
/** Whether an answer says something: skipped, a choice made, or a note written. */
export const answered = (a: Answer | undefined) => Boolean(a && (isSkip(a) || a.choices.length > 0 || Boolean(a.text)))

// One item's answer, checked against the item; `strict` refuses what does not fit, otherwise it
// keeps what still fits (a draft or an earlier send carried to a newer version).
function fit(item: Item, raw: unknown, strict: boolean): Answer | undefined {
  const no = (why: string) => (strict ? fail(`${item.id}: ${why}`) : undefined)
  if (!isObj(raw)) return no('an answer is an object')
  if (raw.skip !== undefined) {
    if (raw.skip !== true || Object.keys(raw).length !== 1) return no('a skipped item has only "skip": true')
    return { skip: true }
  }
  for (const key of Object.keys(raw)) if (key !== 'choices' && key !== 'text') return no(`unknown field "${key.slice(0, 24)}"`)
  const known = new Set(item.choices.map((c) => c.id))
  const given = raw.choices === undefined ? [] : Array.isArray(raw.choices) ? raw.choices : no('choices must be a list')
  if (!given) return undefined
  let choices: string[] = []
  for (const c of given) {
    if (typeof c !== 'string' || !known.has(c)) {
      if (strict) return no(`no choice "${String(c).slice(0, 32)}"`)
      continue
    }
    if (!choices.includes(c)) choices.push(c)
  }
  if (!item.multi && choices.length > 1) {
    if (strict) return no('only one choice can be made here')
    choices = choices.slice(0, 1)
  }
  // Kept in the item's own order, whatever order they were picked in.
  choices = item.choices.map((c) => c.id).filter((c) => choices.includes(c))
  let note: string | undefined
  if (raw.text !== undefined) {
    if (item.text === undefined) return no('this item takes no text')
    if (typeof raw.text !== 'string') return no('text must be text')
    const t = raw.text.replace(/\r\n?/g, '\n').trim()
    if (t.length > DECISIONS_CAPS.answer) return no(`text is longer than ${DECISIONS_CAPS.answer} characters`)
    if (CONTROL.test(t)) return no('text has control characters')
    if (t) note = t
  }
  return note === undefined ? { choices } : { choices, text: note }
}

/** Answers sent to a questionnaire, checked whole: `{ invalid }` names the first that does not fit. */
export function checkAnswers(decisions: Decisions, value: unknown): { answers: Answers } | { invalid: string } {
  try {
    if (!isObj(value)) return fail('answers are an object of item id to answer')
    const out: Answers = {}
    for (const [key, raw] of Object.entries(value)) {
      const item = decisions.items.find((i) => i.id === key) ?? fail(`there is no item "${key.slice(0, 32)}"`)
      const a = fit(item, raw, true)!
      if (answered(a)) out[key] = a
    }
    if (!Object.keys(out).length) fail('nothing is answered yet')
    return { answers: out }
  } catch (error) {
    if (error instanceof Invalid) return { invalid: `The answers did not validate: ${error.message}` }
    throw error
  }
}

/** What of earlier answers still fits this questionnaire: a draft or a send carried to a newer version. */
export function carryAnswers(decisions: Decisions, value: unknown): Answers {
  const out: Answers = {}
  if (!isObj(value)) return out
  for (const item of decisions.items) {
    const a = value[item.id] === undefined ? undefined : fit(item, value[item.id], false)
    if (a && answered(a)) out[item.id] = a
  }
  return out
}

const same = (a: Answer | undefined, b: Answer | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** One item's answer in words: the chosen labels and the note, "skipped", or null when open. */
export function answerWords(item: Item, a: Answer | undefined): string | null {
  if (!a || !answered(a)) return null
  if (isSkip(a)) return 'skipped'
  const labels = a.choices.map((c) => item.choices.find((x) => x.id === c)?.label ?? c)
  const note = a.text ? `"${a.text.replace(/\s*\n\s*/g, ' ')}"` : ''
  return labels.length ? (note ? `${labels.join(', ')}; ${note}` : labels.join(', ')) : note
}

/** How many items are answered (choice or note), skipped and left open. */
export function tally(decisions: Decisions, answers: Answers) {
  let chosen = 0, skipped = 0
  for (const item of decisions.items) {
    const a = answers[item.id]
    if (!a || !answered(a)) continue
    if (isSkip(a)) skipped++
    else chosen++
  }
  return { chosen, skipped, open: decisions.items.length - chosen - skipped }
}

/**
 * What goes to the agent when the person presses Send: one readable line per item for the
 * person, then the same answers as data for the agent. `previous`: what was sent from an earlier
 * version, so a changed answer says what it was.
 */
export function answersText(decisions: Decisions, answers: Answers, previous?: Answers): string {
  const { chosen, skipped, open } = tally(decisions, answers)
  const counts = [`${chosen} answered`, skipped && `${skipped} skipped`, open && `${open} left open`].filter(Boolean).join(', ')
  const lines = [`Answers${decisions.title ? ` to ${decisions.title}` : ''} (${counts})`]
  const left: string[] = []
  decisions.items.forEach((item, i) => {
    const words = answerWords(item, answers[item.id])
    if (words === null) return void left.push(item.title)
    const was = previous && previous[item.id] && !same(previous[item.id], answers[item.id]) ? answerWords(item, previous[item.id]) : null
    lines.push(`${i + 1}. ${item.title}: ${words}${was ? ` (changed from: ${was})` : ''}`)
  })
  if (left.length) lines.push(`Left open: ${left.join('; ')}`)
  return lines.join('\n')
}

// Every item of a Send, in order, named and with where it stands, so nothing is dropped and the
// agent never has to map ids back to questions: `answered` (its choices by id and label, its
// note), `skipped`, or `open` (no answer yet).
export type ItemResult = { id: string; title: string; state: 'answered' | 'skipped' | 'open'; choices?: Array<{ id: string; label: string }>; text?: string }
export function answersResult(decisions: Decisions, answers: Answers): ItemResult[] {
  return decisions.items.map((item): ItemResult => {
    const a = answers[item.id]
    if (!a || !answered(a)) return { id: item.id, title: item.title, state: 'open' }
    if (isSkip(a)) return { id: item.id, title: item.title, state: 'skipped' }
    const out: ItemResult = { id: item.id, title: item.title, state: 'answered', choices: a.choices.map((c) => ({ id: c, label: item.choices.find((x) => x.id === c)?.label ?? c })) }
    if (a.text) out.text = a.text
    return out
  })
}

/** The whole turn the agent gets: the readable lines, then every item as JSON in a fence. */
export function answersPrompt(sent: { form: string; text: string; items: ItemResult[] }): string {
  return `${sent.text}\n\n\`\`\`json\n${JSON.stringify({ decisions: sent.form, items: sent.items })}\n\`\`\``
}

/** The ids of the items left open, in order. */
export const openItems = (decisions: Decisions, answers: Answers) => decisions.items.filter((i) => !answered(answers[i.id])).map((i) => i.id)

/** The questionnaire as plain text, for where it cannot be drawn (Discord): numbered, with the choices. */
export function decisionsPlain(decisions: Decisions): string {
  const out: string[] = []
  if (decisions.title) out.push(`**${decisions.title}**`)
  if (decisions.intro) out.push(decisions.intro)
  decisions.items.forEach((item, i) => {
    const head = `**${i + 1}. ${item.title}**${item.badge ? ` (${item.badge})` : ''}`
    const body = [head]
    if (item.why) body.push(item.why)
    if (item.choices.length) body.push(`${item.multi ? 'Pick any' : 'Pick one'}: ${item.choices.map((c) => c.label).join(' / ')}`)
    if (item.text) body.push(`${item.choices.length ? 'Or write' : 'Write'}: ${item.text}`)
    if (item.pictures.length) body.push(`${item.pictures.length} ${item.pictures.length === 1 ? 'picture' : 'pictures'} in the Workspace`)
    out.push(body.join('\n'))
  })
  return out.join('\n\n')
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** A Workspace page that draws the questionnaire with the kit: what a JSON publish is kept as. */
export function decisionsPage(decisions: Decisions, title: string): string {
  // Inside a script element "</" or "<!--" could end it early: every "<" is written as JSON's \u003c.
  const json = JSON.stringify(decisions).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/kit/v2/kit.css">
<script type="module" src="/kit/v2/kit.js"></script>
</head>
<body class="vk">
<main class="vk-page vk-stack">
<script type="application/json" data-vk-decisions>${json}</script>
</main>
</body>
</html>
`
}
