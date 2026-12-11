import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@libsql/client'
import { expect, test } from 'vitest'

import { tempDataDir } from './test/harness.ts'
import { chatGPTCredential, isVoiceAttachment, NoAudioError, transcribe } from './voice.ts'

test('chatGPTCredential skips token sharing and expired logins', async () => {
  const dir = tempDataDir()
  const file = path.join(dir, 'opencode.db')
  const client = createClient({ url: `file:${file}` })
  await client.execute('CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text NOT NULL, active integer, time_updated integer NOT NULL)')
  const rows = [
    // Active, but OpenAI rejects token sharing on dictation and GPT-Live.
    { id: 'sharing', active: 1, time: 3, value: { type: 'oauth', methodID: 'chatgpt-token-sharing', access: 'sharing', expires: 2_000_000 } },
    { id: 'expired', active: 0, time: 2, value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'expired', expires: 1_000 } },
    { id: 'codex', active: 0, time: 1, value: { type: 'oauth', methodID: 'chatgpt-headless', access: 'codex', expires: 2_000_000 } },
  ]
  for (const row of rows) {
    await client.execute({
      sql: `INSERT INTO credential (id, integration_id, value, active, time_updated) VALUES (?, 'openai', ?, ?, ?)`,
      args: [row.id, JSON.stringify(row.value), row.active, row.time],
    })
  }
  client.close()
  expect(await chatGPTCredential({ dbFile: file, now: 1_000_000 })).toEqual({ accessToken: 'codex', accountId: null })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('isVoiceAttachment: browser-recorded webm voice notes are voice, webm videos are not', () => {
  const at = (name: string, contentType: string | null, extra: { waveform?: string; width?: number; height?: number } = {}) =>
    isVoiceAttachment({ name, contentType, duration: 3, waveform: null, width: null, height: null, ...extra })
  expect([
    at('voice-message.webm', 'audio/webm;codecs=opus'),
    at('voice-message.webm', null, { waveform: 'AAEC' }),
    at('voice-message.ogg', 'audio/ogg'),
    at('clip.webm', 'video/webm'),
    at('clip.webm', 'video/webm', { width: 640, height: 480 }),
  ]).toEqual([true, true, true, false, false])
})

test('transcribe: a recording with no sound (container framing only) fails at once, without calling a transcriber', async () => {
  // What Chrome uploads when it stopped before the microphone delivered audio: a WebM Cues element, no header.
  const result = await transcribe({
    db: undefined as never,
    token: '',
    opencodeDbFile: '',
    audio: Buffer.from('1c53bb6b80', 'hex'),
    mediaType: 'audio/webm',
    directory: '.',
    agents: [],
    inSession: true,
  })
  expect(result).toBeInstanceOf(NoAudioError)
  expect((result as Error).message).toMatchInlineSnapshot(`"The voice message has no sound in it (5 bytes). Check the microphone and record it again."`)
})

test('fork: a failed voice note reads in plain words, never the backend\'s JSON or address', async () => {
  const { TranscriptionApiError, TranscriptionError, NoAudioError, voiceFailureText } = await import('./voice.ts')
  const api = (status: number) => voiceFailureText(new TranscriptionApiError({ status: String(status), body: '{"error":{"message":"Unsupported Media Type","type":"invalid_request_error"}}' }))
  expect(api(415)).toBe('The transcription service could not read this voice note (HTTP 415). Please record it again.')
  expect(api(401)).toContain('refused the sign-in')
  expect(api(429)).toContain('busy')
  expect(api(503)).toContain('not working right now (HTTP 503)')
  for (const status of [400, 401, 413, 415, 429, 500]) expect(api(status)).not.toMatch(/[{}"]/)
  expect(voiceFailureText(new TranscriptionError({ reason: 'request to http://10.0.0.5:7071/v1/audio/transcriptions failed' }))).toBe('The transcription service could not be reached. Try again shortly.')
  expect(voiceFailureText(new TranscriptionError({ reason: 'no answer within 10 minutes (Transcription API returned 503: {"detail":"down"})' }))).toBe('Transcription was stopped: no answer within 10 minutes. Try again.')
  expect(voiceFailureText(new TranscriptionError({ reason: 'invalid JSON: <html>' }))).toBe('The voice note could not be transcribed. Try again.')
  // Already plain: passed through.
  expect(voiceFailureText(new NoAudioError({ bytes: '5' }))).toContain('no sound in it')
})
