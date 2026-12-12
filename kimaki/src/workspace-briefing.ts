// Fork: Briefing (Vocorum docs/briefing.md), the Kimaki side. A Briefing is the `briefing` skill's JSON: where things
// stand and everything an agent asks, in one page beside the thread, answered in place and sent once.
//
//   kimaki_workspace put <briefing>.json (or kind briefing)
//     ─▶ readBriefing: pictures named by `path` or `file` become data: URLs, checked with checkBriefing
//     ─▶ hub bot: PUT /hub/workspace/:thread/items/:id, x-ws-kind briefing (an older hub: briefingPage as html)
//     ─▶ Discord bot (copy on): briefingPlain as text, a select per ask (up to 4 asks, each a choice or boxes)
//        and Send, or one "Answer here" button that steps through the asks in a message only the person sees
//   Send (page action "briefing" on the hub, or Send on Discord) ─▶ answersPrompt as the person's turn
//
// The hub arbitrates page and Discord submissions for the same item version.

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
  BRIEFING_CAPS, answerOf, answersOf, answersPrompt, answersText, askItems, briefingPlain, checkBriefing, checkPicks,
  type Answer, type Briefing, type Item, type Pick, type Picks,
} from './briefing.ts'
import { ConfigError } from './errors.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { send } from './prompt.ts'
import { recordAnswers,queueAnswers,unavailable } from './briefing-outbox.ts'
import { choiceKind, takeChoice } from './mirror-choice.ts'

const logger = createLogger('BRIEFING')
const refuse = (reason: string) => new ConfigError({ reason })

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const KEYS = ['id', 'title', 'subtitle', 'send', 'stats', 'callouts', 'sections', 'timeline']
// What the hub takes as a picture (8 MiB of data: URL) is about 6 MiB of image.
const PICTURE_BYTES = Math.floor((BRIEFING_CAPS.picture - 64) * 3 / 4)
// Stands in for a picture where only the count matters (the Discord copy).
const PLACEHOLDER = 'data:image/png;base64,AA=='

type Resolve = (file: string) => Promise<Error | { absolute: string; type: string; size: number }>

/** Whether a parsed .json reads as meant for a Briefing: only its fields, with a list of sections. */
export function looksLikeBriefing(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray((value as Record<string, unknown>)['sections'])
    && Object.keys(value).every((key) => KEYS.includes(key))
}

const run = promisify(execFile)
// A picture too large for the page is made smaller with what the machine has (ImageMagick, or sips on a Mac).
// A picture too large to carry as it is is made smaller with what the machine already has, tried in turn: sips (a
// Mac), Python's Pillow, ImageMagick. Nothing is installed for it; only when none works is it refused.
// as large as still fits, since the page's viewer zooms into a picture's own pixels (2400, then 2000, then 1600 on
// the long side, JPEG quality 82). A GIF too large becomes a still of its first frame (an animated GIF made into a
// JPEG gives one file per frame otherwise); GIFs that fit, up to about 6 MB, are carried as they are and keep moving.
const SIDES = [2400, 2000, 1600]
// Pillow: the first frame, turned upright, no larger than the side on its long edge, as a JPEG of quality 82.
const PILLOW = [
  'import sys',
  'from PIL import Image, ImageOps',
  'src, out, side = sys.argv[1], sys.argv[2], int(sys.argv[3])',
  'im = Image.open(src)',
  'im.seek(0)',
  'im = ImageOps.exif_transpose(im).convert("RGB")',
  'im.thumbnail((side, side))',
  'im.save(out, "JPEG", quality=82)',
].join('\n')
async function shrink(absolute: string): Promise<Buffer | null> {
  const out = path.join(os.tmpdir(), `kimaki-briefing-${process.pid}-${Date.now()}.jpg`)
  const source = /\.gif$/i.test(absolute) ? `${absolute}[0]` : absolute
  try {
    for (const side of SIDES) {
      const tries: [string, string[]][] = [
        ...(process.platform === 'darwin' ? [['sips', ['-Z', String(side), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', absolute, '--out', out]] as [string, string[]]] : []),
        ['python3', ['-c', PILLOW, absolute, out, String(side)]],
        ['magick', [source, '-auto-orient', '-resize', `${side}x${side}>`, '-quality', '82', out]],
        ['convert', [source, '-auto-orient', '-resize', `${side}x${side}>`, '-quality', '82', out]],
      ]
      for (const [command, args] of tries) {
        if (!(await run(command, args, { timeout: 60_000 }).then(() => true, () => false))) continue
        const bytes = await fs.promises.readFile(out).catch(() => null)
        if (bytes && bytes.length <= PICTURE_BYTES) return bytes
        // Made, but still too large: the next, smaller side.
        if (bytes) break
      }
    }
    return null
  } finally {
    await fs.promises.rm(out, { force: true })
  }
}

async function inline(picture: Record<string, unknown>, where: string, resolve: Resolve, pictures: 'inline' | 'count'): Promise<Error | Record<string, unknown>> {
  const named = typeof picture['path'] === 'string' ? picture['path'] : typeof picture['file'] === 'string' ? picture['file'] : null
  if (named === null) return picture
  const { path: _path, file: _file, ...rest } = picture
  const found = await resolve(named)
  if (found instanceof Error) return refuse(`${where}: ${found.message}`)
  const type = IMAGE_TYPES[path.extname(found.absolute).toLowerCase()]
  if (!type) return refuse(`${where}: a picture is a PNG, JPEG, GIF or WebP file.`)
  if (pictures === 'count') return { ...rest, src: PLACEHOLDER }
  const small = found.size > PICTURE_BYTES ? await shrink(found.absolute) : null
  if (found.size > PICTURE_BYTES && !small) return refuse(`${where}: the picture is over ${Math.floor(PICTURE_BYTES / 1024 / 1024)} MB and could not be made smaller here. Make it smaller and publish again.`)
  return { ...rest, src: small ? `data:image/jpeg;base64,${small.toString('base64')}` : `data:${type};base64,${(await fs.promises.readFile(found.absolute)).toString('base64')}` }
}

/**
 * The Briefing in a .json file: `null` when the file is not one (and was not said to be), else the checked
 * Briefing or why it is refused. A picture may name a file (`path`, as the skill writes it, or `file`);
 * `pictures: 'inline'` reads it into a data: URL, `'count'` only keeps its place.
 */
export async function readBriefing({ absolute, said, resolve, pictures }: { absolute: string; said: boolean; resolve: Resolve; pictures: 'inline' | 'count' }): Promise<Error | Briefing | null> {
  let value: unknown
  try {
    value = JSON.parse(await fs.promises.readFile(absolute, 'utf8'))
  } catch {
    return said ? refuse('A Briefing is one JSON object, and this file does not parse as JSON.') : null
  }
  if (!said && !looksLikeBriefing(value)) return null
  const sections = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)['sections'] : undefined
  for (const [s, section] of (Array.isArray(sections) ? sections : []).entries()) {
    const items = section && typeof section === 'object' ? (section as Record<string, unknown>)['items'] : undefined
    for (const [i, item] of (Array.isArray(items) ? items : []).entries()) {
      if (!item || typeof item !== 'object') continue
      const where = `section ${s + 1} item ${i + 1}`
      const fields = item as Record<string, unknown>
      if (Array.isArray(fields['pictures'])) {
        for (const [k, p] of fields['pictures'].entries()) {
          if (!p || typeof p !== 'object') continue
          const done = await inline(p as Record<string, unknown>, `${where} picture ${k + 1}`, resolve, pictures)
          if (done instanceof Error) return done
          fields['pictures'][k] = done
        }
      }
      if (Array.isArray(fields['pairs'])) {
        for (const [k, pair] of fields['pairs'].entries()) {
          if (!Array.isArray(pair)) continue
          for (const [j, p] of pair.entries()) {
            if (!p || typeof p !== 'object') continue
            const done = await inline(p as Record<string, unknown>, `${where} pair ${k + 1} picture ${j + 1}`, resolve, pictures)
            if (done instanceof Error) return done
            pair[j] = done
          }
        }
      }
    }
  }
  const checked = checkBriefing(value)
  return 'invalid' in checked ? refuse(checked.invalid) : checked.briefing
}

/** The turn a Send on the hub's page becomes, from the action's data; null when it is not one. */
export function briefingTurn(item: string, data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { text, answers } = data as Record<string, unknown>
  if (typeof text !== 'string') return null
  return answersPrompt({ item, text, answers: Array.isArray(answers) ? answers.filter((a): a is Answer => !!a && typeof a === 'object' && !Array.isArray(a)) : [] })
}

// --- The Discord copy

// The Briefings posted on Discord, by `<thread>/<item>`, kept in the data folder without their pictures so a
// press after a restart still knows what was asked.
type Kept = { form: Briefing; v: number; message: string }
const kept = new Map<string, Map<string, Kept>>()
const keptFile = (dataDir: string) => path.join(dataDir, 'workspace-briefings.json')
function forms(dataDir: string): Map<string, Kept> {
  let all = kept.get(dataDir)
  if (all) return all
  all = new Map()
  kept.set(dataDir, all)
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(keptFile(dataDir), 'utf8'))
    for (const [key, entry] of saved && typeof saved === 'object' ? Object.entries(saved) : []) {
      const { form, v, message } = (entry ?? {}) as Partial<Kept>
      const checked = checkBriefing(form)
      if ('briefing' in checked && typeof v === 'number' && typeof message === 'string') all.set(key, { form: checked.briefing, v, message })
    }
  } catch {
    // Nothing posted yet.
  }
  return all
}
const stripped = (b: Briefing): Briefing => ({
  ...b,
  sections: b.sections.map((s) => ({ ...s, items: s.items.map((item) => ({ ...item, pictures: item.pictures.map((p) => ({ ...p, src: PLACEHOLDER })), pairs: item.pairs.map((pair) => pair.map((p) => ({ ...p, src: PLACEHOLDER }))) })) })),
})
function keep(dataDir: string, key: string, entry: Kept | null) {
  const all = forms(dataDir)
  if (entry) all.set(key, { ...entry, form: stripped(entry.form) })
  else if (!all.delete(key)) return
  for (const draft of [...drafts.keys()]) if (draft.startsWith(`${key}/`)) drafts.delete(draft)
  try {
    const temp = `${keptFile(dataDir)}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 })
    fs.renameSync(temp, keptFile(dataDir))
  } catch (error) {
    logger.warn('could not keep the Briefings posted', error)
  }
}
export const forgetBriefing = (dataDir: string, key: string) => keep(dataDir, key, null)
/** Kept after the message is posted, so its presses know what was asked. */
export const postedBriefing = (dataDir: string, key: string, entry: Kept) => keep(dataDir, key, entry)

// What each person picked so far on Discord, by `<thread>/<item>/<user>`; a new version starts over.
const drafts = new Map<string, { v: number; picks: Picks }>()
function draftOf(key: string, user: string, v: number) {
  const id = `${key}/${user}`
  let draft = drafts.get(id)
  if (!draft || draft.v !== v) {
    draft = { v, picks: {} }
    drafts.set(id, draft)
    if (drafts.size > 500) drafts.delete(drafts.keys().next().value!)
  }
  return draft
}

const NOTE = '-# Send once from either chat.'

export function claimBriefing(bot:Bot,sessionId:string,item:string,v:number,briefing:string) {
  return takeChoice(bot,{kind:'briefing',sessionId,id:JSON.stringify([sessionId,item,v,briefing]),label:'Sent'})
}

choiceKind('briefing',async(bot,{sessionId,id,label})=>{
  const [session,item,v,briefing]=JSON.parse(id)
  const thread=sessionId && bot.store.getState().sessionThreads[sessionId]
  if(thread && session===sessionId){
    const key=`${thread}/${item}`
    const entry=forms(bot.dataDir).get(key)
    if(entry && entry.v===v && entry.form.id===briefing){
      forgetBriefing(bot.dataDir,key)
      const channel=await bot.discord.channels.fetch(thread).catch(()=>null)
      if(channel?.isTextBased()) await channel.messages.edit(entry.message,{components:[]}).catch(error=>logger.warn('could not close briefing',error))
    }
  }
  return {chosen:true,label}
})
const SKIP = '__skip'
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
// Selects stand in for the page while there are few asks and each is one choice or a set of boxes.
const asSelects = (b: Briefing) => {
  const asks = askItems(b)
  return asks.length <= 4 && asks.every((item) => !item.free && (item.choices.length > 0) !== (item.multi.length > 0))
}
const sendLabel = (b: Briefing) => clip(b.send ?? 'Send all answers', 80)
const row = (...components: MessageActionRowComponentBuilder[]) => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...components)

// Option values are indexes (`c<n>`, `m<n>`): a label may be longer than Discord takes as a value.
function choiceSelect(item: Item, index: number, customId: string, pick: Pick | undefined) {
  const chosen = pick && 'choice' in pick ? pick.choice : undefined
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(clip(`${index + 1}. ${item.title}`, 150)).setMinValues(0).setMaxValues(1).addOptions(
    ...item.choices.map((c, n) => ({ label: clip(c.label, 100), value: `c${n}`, default: c.label === chosen })),
    { label: 'Skip this one', value: SKIP, default: !!pick && 'skip' in pick },
  )
}
function boxesSelect(item: Item, index: number, customId: string, pick: Pick | undefined) {
  const ticked = pick && 'ticked' in pick ? (pick.ticked ?? []) : []
  return new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(clip(`${index + 1}. ${item.title} (tick any)`, 150)).setMinValues(0).setMaxValues(item.multi.length).addOptions(
    ...item.multi.map((m, n) => ({ label: clip(m, 100), value: `m${n}`, default: ticked.includes(m) })),
  )
}

// The Briefing's pictures as files for the Discord message, in page order, as many as Discord takes (10 files and
// the server's upload size); `left` counts the rest.
export function briefingFiles(form: Briefing, maxBytes: number): { files: Array<{ attachment: Buffer; name: string }>; left: number } {
  const files: Array<{ attachment: Buffer; name: string }> = []
  let left = 0
  let total = 0
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  for (const item of form.sections.flatMap((section) => section.items)) {
    const all = [...item.pairs.flat(), ...item.pictures]
    for (const [n, picture] of all.entries()) {
      const found = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(picture.src)
      const bytes = found ? Buffer.from(found[2]!, 'base64') : null
      if (!bytes || bytes.length < 16 || files.length >= 10 || total + bytes.length > maxBytes) {
        if (bytes && bytes.length >= 16) left++
        continue
      }
      total += bytes.length
      const ext = found![1] === 'jpeg' ? 'jpg' : found![1]
      files.push({ attachment: bytes, name: `${slug(item.id)}-${n + 1}${picture.caption ? `-${slug(picture.caption)}` : ''}.${ext}` })
    }
  }
  return { files, left }
}

/** The message that stands for a Briefing on Discord; `attached` pictures go with it as files. */
export function briefingMessage({ item, title, v, form, attached }: { item: string; title: string; v: number; form: Briefing; attached?: { files: number; left: number } }) {
  const head = `Workspace · ${title} · v${v}`
  // The pictures are on the message, not only in the Workspace.
  const plain = attached?.files
    ? `${briefingPlain(form).replace(/(\d+) (pictures?) in the Workspace/g, '$1 $2 attached')}${attached.left ? `\n\n${attached.left} more ${attached.left === 1 ? 'picture' : 'pictures'} did not fit on Discord` : ''}`
    : briefingPlain(form)
  const room = 2000 - head.length - NOTE.length - 8
  const content = `${head}\n\n${plain.length > room ? `${plain.slice(0, room - 40)}…\n(the rest: open it in Vocorum)` : plain}\n\n${NOTE}`
  const asks = askItems(form)
  if (asks.length === 0) return { content, components: [] }
  const send = new ButtonBuilder().setCustomId(`brief:send:${item}`).setLabel(sendLabel(form)).setStyle(ButtonStyle.Success)
  const components = asSelects(form)
    ? [...asks.map((it, index) => row(it.choices.length ? choiceSelect(it, index, `brief:pick:${item}:${index}`, undefined) : boxesSelect(it, index, `brief:pick:${item}:${index}`, undefined))), row(send)]
    : [row(new ButtonBuilder().setCustomId(`brief:step:${item}:0`).setLabel('Answer here').setStyle(ButtonStyle.Success))]
  return { content, components }
}

// One ask of the Briefing, in a message only the person who pressed sees.
function step(form: Briefing, item: string, index: number, picks: Picks) {
  const asks = askItems(form)
  const it = asks[index]!
  const pick = picks[it.id]
  const lines = [`**${index + 1}/${asks.length}. ${it.title}**${it.badge ? ` (${it.badge})` : ''}`]
  for (const p of it.text) lines.push(clip(p.replace(/<\/?(b|i|code)>/g, ''), 600))
  if (it.free) lines.push(`${it.choices.length || it.multi.length ? 'You can also write' : 'Write'}: ${it.free_hint ?? 'anything to add'}`)
  const pictures = it.pictures.length + it.pairs.length * 2
  if (pictures) lines.push(`${pictures} ${pictures === 1 ? 'picture' : 'pictures'} in the Workspace`)
  lines.push(pick && 'skip' in pick ? 'Your answer: skipped' : answerOf(pick) ? `Your answer: ${answerOf(pick)}` : 'Not answered yet')
  const last = index === asks.length - 1
  const buttons = [
    ...(index > 0 ? [new ButtonBuilder().setCustomId(`brief:back:${item}:${index}`).setLabel('Back').setStyle(ButtonStyle.Secondary)] : []),
    new ButtonBuilder().setCustomId(`brief:skip:${item}:${index}`).setLabel('Skip').setStyle(ButtonStyle.Secondary),
    ...(it.free ? [new ButtonBuilder().setCustomId(`brief:write:${item}:${index}`).setLabel('Write an answer').setStyle(ButtonStyle.Secondary)] : []),
    last
      ? new ButtonBuilder().setCustomId(`brief:send:${item}`).setLabel(sendLabel(form)).setStyle(ButtonStyle.Success)
      : new ButtonBuilder().setCustomId(`brief:next:${item}:${index}`).setLabel('Next').setStyle(ButtonStyle.Secondary),
  ]
  return {
    content: `${clip(lines.join('\n\n'), 1900)}\n\n${NOTE}`,
    components: [
      ...(it.choices.length ? [row(choiceSelect(it, index, `brief:choose:${item}:${index}`, pick))] : []),
      ...(it.multi.length ? [row(boxesSelect(it, index, `brief:tick:${item}:${index}`, pick))] : []),
      row(...buttons),
    ],
  }
}

type Pressed = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction
function context(bot: Bot, interaction: Pressed) {
  const [, action = '', item = '', at = '0'] = interaction.customId.split(':')
  const key = `${interaction.channelId}/${item}`
  const entry = forms(bot.dataDir).get(key)
  const index = Number(at)
  const asks = entry ? askItems(entry.form) : []
  if (!entry || !Number.isInteger(index) || index < 0 || index >= asks.length) return null
  return { action, item, key, entry, index, ask: asks[index]!, draft: draftOf(key, interaction.user.id, entry.v) }
}
type Context = NonNullable<ReturnType<typeof context>>
const gone = (interaction: Pressed) =>
  interaction.reply({ content: 'This Briefing is no longer here. Open the newest one in the thread.', flags: MessageFlags.Ephemeral })

// One part of a pick changed (the choice, the boxes or the words); the rest stays.
function change(c: Context, part: { choice?: string | null; ticked?: string[]; text?: string | null }) {
  const before = c.draft.picks[c.ask.id]
  const was = before && !('skip' in before) ? before : {}
  const next: { choice?: string; ticked?: string[]; text?: string } = { ...was }
  if (part.choice !== undefined) part.choice === null ? delete next.choice : (next.choice = part.choice)
  if (part.ticked !== undefined) part.ticked.length ? (next.ticked = part.ticked) : delete next.ticked
  if (part.text !== undefined) part.text === null ? delete next.text : (next.text = part.text)
  if (next.choice || next.ticked?.length || next.text) c.draft.picks[c.ask.id] = next
  else delete c.draft.picks[c.ask.id]
}
function picked(c: Context, values: readonly string[], kind: 'choice' | 'boxes') {
  if (values.includes(SKIP)) return void (c.draft.picks[c.ask.id] = { skip: true })
  if (kind === 'choice') change(c, { choice: c.ask.choices[Number(values[0]?.slice(1))]?.label ?? null })
  else change(c, { ticked: c.ask.multi.filter((_, n) => values.includes(`m${n}`)) })
}

async function sendAnswers(bot: Bot, interaction: ButtonInteraction, c: Context) {
  const { form } = c.entry
  const checked = checkPicks(form, c.draft.picks)
  if ('invalid' in checked) return interaction.reply({ content: /nothing is answered/.test(checked.invalid) ? 'Nothing is answered yet.' : checked.invalid, flags: MessageFlags.Ephemeral })
  const picks = checked.picks
  const body = {v:c.entry.v,briefing:form.id,picks,answers:answersOf(form,picks),text:answersText(form,picks),user_id:interaction.user.id}
  const prompt = answersPrompt({ item: c.item, text: body.text, answers: body.answers })
  const ephemeral = interaction.message.flags.has(MessageFlags.Ephemeral)
  await (ephemeral ? interaction.update({ content: `Sending your answers…\n\n${NOTE}`, components: [] }) : interaction.deferReply({ flags: MessageFlags.Ephemeral }))
  const sessionId=bot.store.getState().roots[interaction.channelId]
  if(!sessionId) return interaction.editReply({content:'This session is no longer available.'})
  const entry={sessionId,item:c.item,body}
  let pending=false
  if(bot.peerDataDirs.length){
    const result=await recordAnswers(bot,entry)
    if(result?.status===409) return interaction.editReply({content:'These answers are already being sent or the Briefing has changed.'})
    pending=unavailable(result)
    if(!pending && result?.status!==200) return interaction.editReply({content:'Could not save your answers in Vocorum. Your selections are kept. Try again.'})
  }
  const claimed=await claimBriefing(bot,sessionId,c.item,c.entry.v,form.id)
  if(!claimed.chosen) return interaction.editReply({content:'Already sent.'})
  if(pending) queueAnswers(bot,entry)
  const result = await send(bot, { threadId: interaction.channelId, prompt, user: [interaction.user.id] }, { localOnly: true, username: interaction.user.username })
  const said = result instanceof Error ? `Not sent: ${result.message}` : `Sent to the agent.\n\n${NOTE}`
  if (!(result instanceof Error)) {
    drafts.delete(`${c.key}/${interaction.user.id}`)
    logger.log(`Briefing ${form.id} of item ${c.item} in thread ${interaction.channelId}: answers sent from Discord`)
  }
  return ephemeral ? interaction.editReply({ content: said, components: [] }) : interaction.editReply({ content: said })
}

async function button(bot: Bot, interaction: ButtonInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  const { form } = c.entry
  if (c.action === 'send') return sendAnswers(bot, interaction, c)
  if (c.action === 'step') return interaction.reply({ ...step(form, c.item, 0, c.draft.picks), flags: MessageFlags.Ephemeral })
  if (c.action === 'write') {
    const before = c.draft.picks[c.ask.id]
    const input = new TextInputBuilder().setCustomId('text').setLabel(clip(c.ask.free_hint ?? 'Your answer', 45)).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(BRIEFING_CAPS.answer)
    if (before && 'text' in before && before.text) input.setValue(before.text)
    return interaction.showModal(new ModalBuilder().setCustomId(`brief:note:${c.item}:${c.index}`).setTitle(clip(`${c.index + 1}. ${c.ask.title}`, 45)).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)))
  }
  if (c.action === 'skip') c.draft.picks[c.ask.id] = { skip: true }
  const last = askItems(form).length - 1
  const next = c.action === 'back' ? Math.max(0, c.index - 1) : c.action === 'skip' || c.action === 'next' ? Math.min(last, c.index + 1) : c.index
  return interaction.update(step(form, c.item, next, c.draft.picks))
}

async function chosen(bot: Bot, interaction: StringSelectMenuInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  const kind = c.action === 'tick' || (c.action === 'pick' && c.ask.choices.length === 0) ? 'boxes' : 'choice'
  picked(c, interaction.values, kind)
  // On the shared message the menu shows what this person picked only to them; nothing to redraw.
  return c.action === 'pick' ? interaction.deferUpdate() : interaction.update(step(c.entry.form, c.item, c.index, c.draft.picks))
}

async function written(bot: Bot, interaction: ModalSubmitInteraction) {
  const c = context(bot, interaction)
  if (!c) return gone(interaction)
  const text = interaction.fields.getTextInputValue('text').replace(/\r\n?/g, '\n').trim()
  change(c, { text: text || null })
  if (interaction.isFromMessage()) return interaction.update(step(c.entry.form, c.item, c.index, c.draft.picks))
  return interaction.reply({ content: 'Noted.', flags: MessageFlags.Ephemeral })
}

export const briefingRoutes: InteractionRoutes = { buttons: { 'brief:': button }, selects: { 'brief:': chosen }, modals: { 'brief:': written } }
