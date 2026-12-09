// Fork: Decisions (Vocorum docs/decisions.md), the Kimaki side. A questionnaire is plain JSON that an agent
// publishes with kimaki_workspace; the hub keeps it as a page that draws it, and one Send there gives every
// answer to the agent as one turn.
//
//   kimaki_workspace put <questionnaire>.json (or kind decisions)
//     ─▶ readQuestionnaire: pictures named as local files become data: URLs, checked with checkDecisions
//     ─▶ hub bot: PUT /hub/workspace/:thread/items/:id, x-ws-kind decisions (an older hub: decisionsPage as html)
//     ─▶ Discord bot (copy on): decisionsPlain as text, a select per item (up to 4 items, all with choices)
//        and Send, or one "Answer here" button that steps through the items in a message only the person sees
//   Send (page action "decisions" on the hub, or Send on Discord) ─▶ answersPrompt as the person's turn
//
// Answers given on Discord reach the agent but are not kept by the hub, so the page does not show them as sent.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type MessageActionRowComponentBuilder, type ModalSubmitInteraction, type StringSelectMenuInteraction,
} from 'discord.js'

import type { Bot } from './bot.ts'
import {
  DECISIONS_CAPS, answerWords, answersPrompt, answersResult, answersText, checkAnswers, checkDecisions, decisionsPlain,
  type Answer, type Answers, type Decisions, type ItemResult,
} from './decisions.ts'
import { ConfigError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'

const logger = createLogger('DECISIONS')
const refuse = (reason: string) => new ConfigError({ reason })

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const KEYS = ['id', 'title', 'intro', 'send', 'items']
// What the hub takes as a picture (8 MiB of data: URL) is about 6 MiB of image.
const PICTURE_BYTES = Math.floor((DECISIONS_CAPS.picture - 64) * 3 / 4)
// Stands in for a picture where only the count matters (the Discord copy).
const PLACEHOLDER = 'data:image/png;base64,AA=='

type Resolve = (file: string) => Promise<Error | { absolute: string; type: string; size: number }>

/** Whether a parsed .json reads as meant for a questionnaire: only its fields, with a list of items. */
export function looksLikeDecisions(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>)['items'])
    && Object.keys(value).every((key) => KEYS.includes(key))
}

const run = promisify(execFile)
// A picture too large for the page is made smaller with what the machine has (ImageMagick, or sips on a Mac).
async function shrink(absolute: string): Promise<Buffer | null> {
  const out = path.join(os.tmpdir(), `kimaki-decisions-${process.pid}-${Date.now()}.jpg`)
  const tries: [string, string[]][] = [
    ['magick', [absolute, '-auto-orient', '-resize', '1600x1600>', '-quality', '82', out]],
    ['convert', [absolute, '-auto-orient', '-resize', '1600x1600>', '-quality', '82', out]],
    ['sips', ['-Z', '1600', '-s', 'format', 'jpeg', absolute, '--out', out]],
  ]
  try {
    for (const [command, args] of tries) {
      if (await run(command, args, { timeout: 60_000 }).then(() => true, () => false)) {
        const bytes = await fs.promises.readFile(out).catch(() => null)
        if (bytes && bytes.length <= PICTURE_BYTES) return bytes
      }
    }
    return null
  } finally {
    await fs.promises.rm(out, { force: true })
  }
}

/**
 * The questionnaire in a .json file: `null` when the file is not one (and was not said to be), else the
 * checked questionnaire or why it is refused. A picture may name a file (`{"file": "shots/a.png"}`) inside
 * the session or temp folder; `pictures: 'inline'` reads it into a data: URL, `'count'` only keeps its place.
 */
export async function readQuestionnaire({ absolute, said, resolve, pictures }: { absolute: string; said: boolean; resolve: Resolve; pictures: 'inline' | 'count' }): Promise<Error | Decisions | null> {
  let value: unknown
  try {
    value = JSON.parse(await fs.promises.readFile(absolute, 'utf8'))
  } catch {
    return said ? refuse('A questionnaire is one JSON object, and this file does not parse as JSON.') : null
  }
  if (!said && !looksLikeDecisions(value)) return null
  const items = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)['items'] : undefined
  for (const [i, item] of (Array.isArray(items) ? items : []).entries()) {
    const list = item && typeof item === 'object' ? (item as Record<string, unknown>)['pictures'] : undefined
    if (!Array.isArray(list)) continue
    for (const [k, picture] of list.entries()) {
      if (!picture || typeof picture !== 'object' || typeof (picture as Record<string, unknown>)['file'] !== 'string') continue
      const { file, ...rest } = picture as Record<string, unknown>
      const where = `item ${i + 1} picture ${k + 1}`
      const found = await resolve(file as string)
      if (found instanceof Error) return refuse(`${where}: ${found.message}`)
      const type = IMAGE_TYPES[path.extname(found.absolute).toLowerCase()]
      if (!type) return refuse(`${where}: a picture is a PNG, JPEG, GIF or WebP file.`)
      let src = PLACEHOLDER
      if (pictures === 'inline') {
        const small = found.size > PICTURE_BYTES ? await shrink(found.absolute) : null
        if (found.size > PICTURE_BYTES && !small) return refuse(`${where}: the picture is over ${Math.floor(PICTURE_BYTES / 1024 / 1024)} MB and could not be made smaller here. Make it smaller and publish again.`)
        src = small ? `data:image/jpeg;base64,${small.toString('base64')}` : `data:${type};base64,${(await fs.promises.readFile(found.absolute)).toString('base64')}`
      }
      list[k] = { ...rest, src }
    }
  }
  const checked = checkDecisions(value)
  return 'invalid' in checked ? refuse(checked.invalid) : checked.decisions
}

/** The turn a Send on the hub's page becomes, from the action's data; null when it is not one. */
export function decisionsTurn(data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { form, text, items } = data as Record<string, unknown>
  if (typeof text !== 'string') return null
  return answersPrompt({
    form: typeof form === 'string' ? form : '',
    text,
    items: Array.isArray(items) ? items.filter((item): item is ItemResult => !!item && typeof item === 'object' && !Array.isArray(item)) : [],
  })
}

// --- The Discord copy

// The questionnaires posted on Discord, by `<thread>/<item>`, kept in the data folder without their pictures
// so a press after a restart still knows what was asked.
type Kept = { form: Decisions; v: number; message: string }
const kept = new Map<string, Map<string, Kept>>()
const keptFile = (dataDir: string) => path.join(dataDir, 'workspace-decisions.json')
function forms(dataDir: string): Map<string, Kept> {
  let all = kept.get(dataDir)
  if (all) return all
  all = new Map()
  kept.set(dataDir, all)
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(keptFile(dataDir), 'utf8'))
    for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
      const { form, v, message } = (entry ?? {}) as Partial<Kept>
      const checked = checkDecisions(form)
      if ('decisions' in checked && typeof v === 'number' && typeof message === 'string') all.set(key, { form: checked.decisions, v, message })
    }
  } catch {
    // Nothing posted yet.
  }
  return all
}
function keep(dataDir: string, key: string, entry: Kept | null) {
  const all = forms(dataDir)
  if (entry) all.set(key, { ...entry, form: { ...entry.form, items: entry.form.items.map((item) => ({ ...item, pictures: item.pictures.map((p) => ({ ...p, src: PLACEHOLDER })) })) } })
  else if (!all.delete(key)) return
  for (const draft of [...drafts.keys()]) if (draft.startsWith(`${key}/`)) drafts.delete(draft)
  try {
    const temp = `${keptFile(dataDir)}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 })
    fs.renameSync(temp, keptFile(dataDir))
  } catch (error) {
    logger.warn('could not keep the questionnaires posted', error)
  }
}
export const forgetDecisions = (dataDir: string, key: string) => keep(dataDir, key, null)

// What each person picked so far on Discord, by `<thread>/<item>/<user>`; a new version starts over.
const drafts = new Map<string, { v: number; answers: Answers }>()
function draftOf(key: string, user: string, v: number) {
  const id = `${key}/${user}`
  let draft = drafts.get(id)
  if (!draft || draft.v !== v) {
    draft = { v, answers: {} }
    drafts.set(id, draft)
    if (drafts.size > 500) drafts.delete(drafts.keys().next().value!)
  }
  return draft
}

const NOTE = '-# Answers sent here reach the agent; the Vocorum page does not show them as sent.'
const SKIP = '__skip'
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
// Selects stand in for the page while there are few items and each has choices to pick from.
const asSelects = (form: Decisions) => form.items.length <= 4 && form.items.every((item) => item.choices.length > 0)

function select(form: Decisions, index: number, customId: string, answer: Answer | undefined) {
  const item = form.items[index]!
  const picked = answer && 'choices' in answer ? answer.choices : []
  const skipped = !!answer && 'skip' in answer
  const menu = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder(clip(`${index + 1}. ${item.title}`, 150))
    .setMinValues(0)
    .setMaxValues(item.multi ? item.choices.length : 1)
    .addOptions(
      ...item.choices.map((choice) => ({ label: clip(choice.label, 100), value: choice.id, default: picked.includes(choice.id), ...(choice.detail && { description: clip(choice.detail, 100) }) })),
      ...(item.multi ? [] : [{ label: 'Skip this one', value: SKIP, default: skipped }]),
    )
  return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(menu)
}

/** The message that stands for a questionnaire on Discord. */
export function decisionsMessage({ item, title, v, form }: { item: string; title: string; v: number; form: Decisions }) {
  const head = `Workspace · ${title} · v${v}`
  const plain = decisionsPlain(form)
  const room = 2000 - head.length - NOTE.length - 8
  const content = `${head}\n\n${plain.length > room ? `${plain.slice(0, room - 40)}…\n(the rest: Answer here)` : plain}\n\n${NOTE}`
  const send = new ButtonBuilder().setCustomId(`dec:send:${item}`).setLabel(clip(form.send ?? 'Send all answers', 80)).setStyle(ButtonStyle.Success)
  const components = asSelects(form)
    ? [...form.items.map((_, index) => select(form, index, `dec:pick:${item}:${index}`, undefined)), new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(send)]
    : [new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(new ButtonBuilder().setCustomId(`dec:step:${item}:0`).setLabel('Answer here').setStyle(ButtonStyle.Success))]
  return { content, components }
}

/** Kept after the message is posted, so its presses know what was asked. */
export function postedDecisions(dataDir: string, key: string, entry: Kept) {
  keep(dataDir, key, entry)
}

// One item of the questionnaire, in a message only the person who pressed sees.
function step(form: Decisions, item: string, index: number, answers: Answers) {
  const it = form.items[index]!
  const words = answerWords(it, answers[it.id])
  const lines = [`**${index + 1}/${form.items.length}. ${it.title}**${it.badge ? ` (${it.badge})` : ''}`]
  if (it.why) lines.push(clip(it.why, 1200))
  if (it.text) lines.push(`${it.choices.length ? 'You can also write' : 'Write'}: ${it.text}`)
  if (it.pictures.length) lines.push(`${it.pictures.length} ${it.pictures.length === 1 ? 'picture' : 'pictures'} in the Workspace`)
  lines.push(words ? `Your answer: ${words}` : 'Not answered yet')
  const last = index === form.items.length - 1
  const buttons = [
    ...(index > 0 ? [new ButtonBuilder().setCustomId(`dec:back:${item}:${index}`).setLabel('Back').setStyle(ButtonStyle.Secondary)] : []),
    new ButtonBuilder().setCustomId(`dec:skip:${item}:${index}`).setLabel('Skip').setStyle(ButtonStyle.Secondary),
    ...(it.text ? [new ButtonBuilder().setCustomId(`dec:write:${item}:${index}`).setLabel('Write an answer').setStyle(ButtonStyle.Secondary)] : []),
    last
      ? new ButtonBuilder().setCustomId(`dec:send:${item}`).setLabel(clip(form.send ?? 'Send all answers', 80)).setStyle(ButtonStyle.Success)
      : new ButtonBuilder().setCustomId(`dec:next:${item}:${index}`).setLabel('Next').setStyle(ButtonStyle.Secondary),
  ]
  return {
    content: `${clip(lines.join('\n\n'), 1900)}\n\n${NOTE}`,
    components: [
      ...(it.choices.length ? [select(form, index, `dec:spick:${item}:${index}`, answers[it.id])] : []),
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...buttons),
    ],
  }
}

type Pressed = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
function context(bot: Bot, interaction: Pressed) {
  const [, action = '', item = '', at = '0'] = interaction.customId.split(':')
  const key = `${interaction.channelId}/${item}`
  const entry = forms(bot.dataDir).get(key)
  const index = Number(at)
  if (!entry || !Number.isInteger(index) || index < 0 || index >= entry.form.items.length) return null
  return { action, item, key, entry, index, draft: draftOf(key, interaction.user.id, entry.v) }
}
const gone = (interaction: Pressed) =>
  interaction.reply({ content: 'This questionnaire is no longer here. Open the newest one in the thread.', flags: MessageFlags.Ephemeral })

function pick(answers: Answers, form: Decisions, index: number, values: readonly string[]) {
  const it = form.items[index]!
  const before = answers[it.id]
  const note = before && 'text' in before ? before.text : undefined
  if (values.includes(SKIP)) answers[it.id] = { skip: true }
  else if (values.length || note) answers[it.id] = { choices: it.choices.map((c) => c.id).filter((c) => values.includes(c)), ...(note && { text: note }) }
  else delete answers[it.id]
}

async function sendAnswers(bot: Bot, interaction: ButtonInteraction, c: NonNullable<ReturnType<typeof context>>) {
  const { form } = c.entry
  const checked = checkAnswers(form, c.draft.answers)
  if ('invalid' in checked) return interaction.reply({ content: /nothing is answered/.test(checked.invalid) ? 'Nothing is answered yet.' : checked.invalid, flags: MessageFlags.Ephemeral })
  const answers = checked.answers
  const prompt = answersPrompt({ form: form.id, text: answersText(form, answers), items: answersResult(form, answers) })
  const ephemeral = interaction.message.flags.has(MessageFlags.Ephemeral)
  await (ephemeral ? interaction.update({ content: `Sending your answers…\n\n${NOTE}`, components: [] }) : interaction.deferReply({ flags: MessageFlags.Ephemeral }))
  const result = await send(bot, { threadId: interaction.channelId, prompt, user: [interaction.user.id] }, { localOnly: true, username: interaction.user.username })
  const said = result instanceof Error ? `Not sent: ${result.message}` : `Sent to the agent.\n\n${NOTE}`
  if (!(result instanceof Error)) {
    drafts.delete(`${c.key}/${interaction.user.id}`)
    logger.log(`questionnaire ${form.id} of item ${c.item} in thread ${interaction.channelId}: answers sent from Discord`)
  }
  return ephemeral ? interaction.editReply({ content: said, components: [] }) : interaction.editReply({ content: said })
}

async function button(bot: Bot, interaction: ButtonInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  const { form } = c.entry
  if (c.action === 'send') return sendAnswers(bot, interaction, c)
  if (c.action === 'step') return interaction.reply({ ...step(form, c.item, 0, c.draft.answers), flags: MessageFlags.Ephemeral })
  if (c.action === 'write') {
    const it = form.items[c.index]!
    const before = c.draft.answers[it.id]
    const input = new TextInputBuilder().setCustomId('text').setLabel(clip(it.text ?? 'Your answer', 45)).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(DECISIONS_CAPS.answer)
    if (before && 'text' in before && before.text) input.setValue(before.text)
    return interaction.showModal(new ModalBuilder().setCustomId(`dec:note:${c.item}:${c.index}`).setTitle(clip(`${c.index + 1}. ${it.title}`, 45)).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)))
  }
  if (c.action === 'skip') c.draft.answers[form.items[c.index]!.id] = { skip: true }
  const last = form.items.length - 1
  const next = c.action === 'back' ? Math.max(0, c.index - 1) : c.action === 'skip' || c.action === 'next' ? Math.min(last, c.index + 1) : c.index
  return interaction.update(step(form, c.item, next, c.draft.answers))
}

async function chosen(bot: Bot, interaction: StringSelectMenuInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  pick(c.draft.answers, c.entry.form, c.index, interaction.values)
  // On the shared message the menu shows what this person picked only to them; nothing to redraw.
  return c.action === 'spick' ? interaction.update(step(c.entry.form, c.item, c.index, c.draft.answers)) : interaction.deferUpdate()
}

async function written(bot: Bot, interaction: ModalSubmitInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  const it = c.entry.form.items[c.index]!
  const text = interaction.fields.getTextInputValue('text').replace(/\r\n?/g, '\n').trim()
  const before = c.draft.answers[it.id]
  const choices = before && 'choices' in before ? before.choices : []
  if (text) c.draft.answers[it.id] = { choices, text }
  else if (choices.length) c.draft.answers[it.id] = { choices }
  else delete c.draft.answers[it.id]
  if (interaction.isFromMessage()) return interaction.update(step(c.entry.form, c.item, c.index, c.draft.answers))
  return interaction.reply({ content: 'Noted.', flags: MessageFlags.Ephemeral })
}

export const decisionsRoutes: InteractionRoutes = { buttons: { 'dec:': button }, selects: { 'dec:': chosen }, modals: { 'dec:': written } }
