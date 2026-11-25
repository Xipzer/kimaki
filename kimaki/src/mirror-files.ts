// Fork: a captionless message is the upload itself. Resolve only its original ingress
// files, and use the hub's stored message as the receipt when history is replayed.
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Bot } from './bot.ts'
import { getJson } from './hub-icons.ts'
import type { MirroredFile, MirroredPrompt } from './queue.ts'
import { attachmentName, sourceId } from './voice-note.ts'

// Older inbox records stored a file name and path but no content type. Keep actual
// PNG/JPEG originals renderable on replay without treating arbitrary bytes as an image.
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
export function originalImageType(data: Buffer): string | undefined {
  if (data.subarray(0, PNG.length).equals(PNG)) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  return undefined
}

export async function readIngressFile(dirs: readonly string[], messageId: string, index: number, file: MirroredFile): Promise<Buffer | null> {
  if (!sourceId.test(messageId)) return null
  const parts = ['attachments', messageId, `${index}-${path.basename(file.name) || 'attachment'}`]
  for (const dir of dirs) {
    const expected = path.resolve(dir, ...parts)
    if (expected !== path.resolve(file.path)) continue
    const [root, real] = await Promise.all([dir, expected].map((p) => fs.realpath(p).catch(() => null)))
    if (root && real === path.join(root, ...parts)) return fs.readFile(real).catch(() => null)
  }
  return null
}

export async function hubHasUpload(bot: Pick<Bot, 'hubUrl' | 'token'>, threadId: string, prompt: MirroredPrompt): Promise<boolean> {
  const hubUrl = bot.hubUrl
  if (!hubUrl || !sourceId.test(threadId) || !sourceId.test(prompt.messageId)) return false
  const copy = await getJson(`${hubUrl}/api/v10/channels/${threadId}/messages/${prompt.messageId}`, { authorization: `Bot ${bot.token}` })
  if (copy?.['id'] !== prompt.messageId || copy['channel_id'] !== threadId) return false
  // Don't revert a later Discord edit with an earlier copy of the upload.
  if (copy['edited_timestamp'] && copy['content'] !== prompt.text) return true
  const attached = copy['attachments']
  return copy['content'] === prompt.text && Array.isArray(attached) && attached.length === prompt.files.length && prompt.files.every((file, i) => {
    const actual = attached[i]
    // The hub keeps its bytes under /attachments/<id>/<name>. An unfilled Discord CDN
    // placeholder is not a receipt. Older prompt metadata used the multipart index as ID.
    if (!actual || typeof actual.id !== 'string' || !sourceId.test(actual.id) || (file.id && actual.id !== file.id)) return false
    if (actual.filename !== attachmentName(file.name) || actual.missing || typeof actual.url !== 'string' || !URL.canParse(actual.url, hubUrl)) return false
    return new URL(actual.url, hubUrl).pathname.endsWith(`/attachments/${actual.id}/${encodeURIComponent(actual.filename)}`)
  })
}
