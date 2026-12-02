// Fork: a Resume button on the line of a run that failed (idea 4). Named run-resume so it never
// meets /resume, which binds a session to a new thread.
//
//   session.execution.failed ─▶ failure line + buttons, key run-resume:<attempt>
//     custom_id run-resume:<attempt>:<cause>[:<providerID/modelID>]
//     cause network ─ Resume            (transport, 5xx, overload, anything not known)
//           blocked ─ Resume on <model> (select of the other configured models)
//           login   ─ How to log in + Resume
//           request ─ Resume when a note fixes it (prefill), else no button
//   press ─▶ type 6 ─▶ [switch model] ─▶ session.synthetic(note, resume: true)
//   synthetic enqueued (both chats) ─▶ line edited: buttons gone, "Resumed by <name>"
//   any other run starts first      ─▶ line edited: "A newer run started"
//
// The same controls sit on a retry that waits a long time (a rate limit can wait for days):
//   session.retry.scheduled, wait >= retryNowAfterMs ─▶ "retrying in 58h 39m, at <time>" + controls
//     run-resume:<attempt>:wait  button "Retry now", and a select of other models
//     run-resume:<attempt>:login "How to log in", when the login is the cause
//   press ─▶ interrupt the waiting run ─▶ [switch model] ─▶ the same hidden note
//
// OpenCode 2.2.7 cannot start a run without input, so the model gets one hidden synthetic note.
// Nothing resumes on its own: only a press.

import { ButtonStyle } from 'discord.js'

import { asSubtext, button, buttonRow, formatError, selectRow, textOnly, type ModelRef, type UiMessage } from './format-parts.ts'

export const RUN_RESUME_PREFIX = 'run-resume:'
export type Cause = 'network' | 'blocked' | 'login' | 'request'
// A run waiting to retry: `until` is when OpenCode retries by itself.
export type Waiting = Failure & { until: number }
export type Failure = { attempt: string; cause: Cause; text: string; message: string; model: string | null }
type StructuredError = { type: string; message: string; status?: number }

export function causeOf(error: StructuredError): { cause: Cause; resumable: boolean } {
  if (error.type === 'provider.content-filter') return { cause: 'blocked', resumable: true }
  if (error.type === 'provider.auth' || error.status === 401) return { cause: 'login', resumable: true }
  // A conversation ending on the model's own message: the note is a new user turn, which fixes it.
  if (/prefill/i.test(error.message)) return { cause: 'request', resumable: true }
  if (error.type === 'provider.invalid-request' || error.type === 'compaction.failed' || (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) {
    return { cause: 'request', resumable: false }
  }
  return { cause: 'network', resumable: true }
}

export const resumeKey = (attempt: string) => `${RUN_RESUME_PREFIX}${attempt}`

// The failure line as first shown: the error and what pressing does.
// Choices for a blocked run: `first` (the thread's recent models, then the preferred ones), then
// the rest in OpenCode's order; never the blocked model; at most 25 (a Discord select).
export function resumeModels({ models, first, blocked }: { models: Readonly<Record<string, { name: string }>>; first: readonly string[]; blocked: string | null }): Array<[string, { name: string }]> {
  const order = [...new Set([...first.filter((ref) => ref in models), ...Object.keys(models)])]
  return order.filter((ref) => ref !== blocked).slice(0, 25).map((ref) => [ref, models[ref]!])
}

export function failureMessage({ failure, models, first = [] }: { failure: Failure; models: Readonly<Record<string, { name: string }>>; first?: readonly string[] }): UiMessage {
  const id = (cause: Cause, extra = '') => `${RUN_RESUME_PREFIX}${failure.attempt}:${cause}${extra}`
  const { cause } = failure
  if (cause === 'blocked') {
    const others = resumeModels({ models, first, blocked: failure.model })
    const content = `${failure.text}\n${asSubtext('The provider blocked this reply, so the same model would be blocked again. Pick another model to resume on.')}`
    if (others.length === 0) return textOnly(content)
    return { content, components: [selectRow({ customId: id('blocked'), placeholder: 'Resume on another model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] }
  }
  if (cause === 'login') {
    return { content: `${failure.text}\n${asSubtext('The login expired. Log in again, then resume.')}`, components: [buttonRow([button({ customId: id('login'), label: 'How to log in' }), button({ customId: id('network'), label: 'Resume', style: ButtonStyle.Primary })])] }
  }
  if (cause === 'request' && !/prefill/i.test(failure.message)) return textOnly(failure.text)
  return { content: failure.text, components: [buttonRow([button({ customId: id(cause), label: 'Resume', style: ButtonStyle.Primary })])] }
}

// "45s", "12m", "58h 39m": a wait a person can read.
export function formatWait(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes / 60}h`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function utcTime(at: number): string {
  const d = new Date(at)
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`
}

export function newWaiting({ error, at, until, attempt, model }: { error: StructuredError; at: number; until: number; attempt: number; model: ModelRef | null }): Waiting {
  const message = error.message.replace(/\s+/g, ' ').slice(0, 200)
  return {
    attempt: at.toString(36), cause: causeOf(error).cause, until, message: error.message, model: model ? `${model.providerID}/${model.id}` : null,
    text: asSubtext(`retrying in ${formatWait(until - at)}, at ${utcTime(until)} (attempt ${attempt}): ${message}`),
  }
}

// The waiting line: retry at once, carry on with another model, or log in first.
export function waitingMessage({ waiting, models, first = [] }: { waiting: Waiting; models: Readonly<Record<string, { name: string }>>; first?: readonly string[] }): UiMessage {
  const id = (cause: string) => `${RUN_RESUME_PREFIX}${waiting.attempt}:${cause}`
  const login = waiting.cause === 'login'
  const buttons = buttonRow([...(login ? [button({ customId: id('login'), label: 'How to log in' })] : []), button({ customId: id('wait'), label: 'Retry now', style: ButtonStyle.Primary })])
  const others = resumeModels({ models, first, blocked: waiting.model })
  const content = `${waiting.text}\n${asSubtext(login ? 'The login is not valid. Log in again, then retry now.' : 'It retries by itself at that time. Retry now, or carry on with another model.')}`
  return { content, components: [buttons, ...(others.length ? [selectRow({ customId: id('wait'), placeholder: 'Switch model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] : [])] }
}

export function newFailure({ error, at, model }: { error: StructuredError; at: number; model: ModelRef | null }): Failure {
  return { attempt: at.toString(36), cause: causeOf(error).cause, text: formatError(error.message), message: error.message, model: model ? `${model.providerID}/${model.id}` : null }
}

// The line after it no longer applies: buttons gone, what happened under the error.
export function settledMessage(failure: Failure, line: string): UiMessage {
  return textOnly(`${failure.text}\n${asSubtext(line)}`)
}

export function resumeNote(failure: Failure): string {
  return `The previous run stopped on an error (${failure.message.replace(/\s+/g, ' ').slice(0, 200)}). Nothing else happened since. Continue the task from where it stopped.`
}

// The note carries this so both chats can show who resumed it.
export type ResumeMark = { attempt: string; by: string; model?: string }
export function readResumeMark(metadata: Readonly<Record<string, unknown>> | undefined): ResumeMark | null {
  const mark = metadata?.['kimakiResume']
  if (!mark || typeof mark !== 'object') return null
  const { attempt, by, model } = mark as Record<string, unknown>
  return typeof attempt === 'string' && typeof by === 'string' ? { attempt, by, ...(typeof model === 'string' && { model }) } : null
}
