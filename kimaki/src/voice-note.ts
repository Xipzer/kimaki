// Fork: the origin of a transcribed prompt. Only the transcription path creates this metadata.
// No path, URL or audio in OpenCode; a peer can look up the original bytes by the two Discord IDs.
import path from 'node:path'
import { z } from 'zod'

export const sourceId = /^\d{1,20}$/
export const attachmentName = (name: string) => path.win32.basename(name).replace(/[\x00-\x1f\x7f]/g, '') || 'attachment'

const voiceNoteSchema = z.object({
  transcript: z.string(),
  durationSecs: z.number().nonnegative().optional().catch(undefined),
  attachment: z.object({
    id: z.string().regex(sourceId),
    name: z.string().transform(attachmentName),
    contentType: z.string().regex(/^audio\/[a-z0-9.+-]+$/i),
  }).optional().catch(undefined),
})

export type VoiceNote = z.infer<typeof voiceNoteSchema>

export function readVoiceNote(value: unknown): VoiceNote | undefined {
  return voiceNoteSchema.safeParse(value).data
}
