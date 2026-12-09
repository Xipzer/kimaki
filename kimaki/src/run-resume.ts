// Fork: a Resume button on the line of a run that failed (idea 4). Named run-resume so it never
// meets /resume, which binds a session to a new thread.
//
//   session.execution.failed ─▶ failure line + buttons, key run-resume:<attempt>
//     custom_id run-resume:<attempt>:<cause>[:<providerID/modelID>]
//     cause network ─ Resume            (transport, 5xx, overload, anything not known)
//           blocked ─ Resume on <model> (select of the other configured models)
//           login   ─ How to log in + Resume
//           request ─ Resume when a note fixes it (prefill), else no button
//           account ─ Resume + a select of other models (out of credit, at a limit, billing off)
//           model   ─ a select of other models (the model is unknown or not available)
//   press ─▶ type 6 ─▶ [switch model] ─▶ session.synthetic(note, resume: true)
//   synthetic enqueued (both chats) ─▶ line edited: buttons gone, "Resumed by <name>"
//   any other run starts first      ─▶ line edited: "A newer run started"
//
// The same controls sit on a retry that waits a long time (a rate limit can wait for days):
//   session.retry.scheduled, wait >= retryNowAfterMs ─▶ "retrying <t:…:R>, <t:…:f>" + controls
//     run-resume:<attempt>:wait  button "Retry now", and a select of other models
//     run-resume:<attempt>:login "How to log in", when the login is the cause
//   press ─▶ interrupt the waiting run ─▶ [switch model] ─▶ the same hidden note
//
// OpenCode 2.2.7 cannot start a run without input, so the model gets one hidden synthetic note.
// Nothing resumes on its own: only a press.

import { ButtonStyle } from 'discord.js'

import { asSubtext, button, buttonRow, formatError, selectRow, textOnly, type ModelRef, type UiMessage } from './format-parts.ts'

export const RUN_RESUME_PREFIX = 'run-resume:'
export type Cause = 'network' | 'blocked' | 'login' | 'request' | 'account' | 'model'
// An account that cannot pay for the request: out of credit, at its usage limit, or billing is off.
// An API key out of credit answers 400, like a malformed request, so the text decides.
const ACCOUNT_TEXT = /credit balance|insufficient[-_\s](?:quota|credits?|funds|balance)|quota[-_\s]exceeded|exceeded your (?:current )?quota|usage[-_\s]limit|spending[-_\s]limit|billing|payment required|out of credits?/i
// Out of credit or unpaid: waiting does not fix it (a usage limit does reset by itself, and is not one of these).
const BILLING_TEXT = /credit balance|insufficient[-_\s](?:credits?|funds|balance)|billing|payment required|out of credits?/i
export function isBillingError(error: StructuredError): boolean {
  return error.status === 402 || BILLING_TEXT.test(error.message)
}

const ACCOUNT_TYPES = new Set(['provider.quota', 'provider.chatgpt-limit', 'provider.go-limit', 'provider.free-limit', 'provider.budget-limit', 'provider.model-budget-limit'])
// A saved login that can no longer renew fails at the token service, which is not typed as auth.
const LOGIN_TEXT = /login failed|invalid_grant|refresh token|token endpoint returned 40[013]\b|oauth token (?:has )?(?:expired|been revoked)/i
// The model cannot take any run: unknown, retired, or not available to this account.
const MODEL_TEXT = /model unavailable|model\b[^.]{0,60}(?:not found|does not exist|is not available|not supported|deprecated)|not_found_error/i
// A run waiting to retry: `until` is when OpenCode retries by itself.
export type Waiting = Failure & { until: number }
export type Failure = { attempt: string; cause: Cause; text: string; message: string; model: string | null }
type StructuredError = { type: string; message: string; status?: number }

export function causeOf(error: StructuredError): { cause: Cause; resumable: boolean } {
  if (error.type === 'provider.content-filter') return { cause: 'blocked', resumable: true }
  if (error.type === 'provider.auth' || error.status === 401 || LOGIN_TEXT.test(error.message)) return { cause: 'login', resumable: true }
  // 403: about who asks, not what was asked.
  if (ACCOUNT_TYPES.has(error.type) || error.status === 402 || error.status === 403 || ACCOUNT_TEXT.test(error.message)) return { cause: 'account', resumable: true }
  // A conversation ending on the model's own message: the note is a new user turn, which fixes it.
  if (/prefill/i.test(error.message)) return { cause: 'request', resumable: true }
  if (MODEL_TEXT.test(error.message)) return { cause: 'model', resumable: true }
  // The summary is written again on a resume, and a second try often fits.
  if (error.type === 'compaction.failed') return { cause: 'network', resumable: true }
  if (error.type === 'provider.invalid-request' || (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)) {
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
  if (cause === 'account' || cause === 'model') {
    const others = resumeModels({ models, first, blocked: failure.model })
    const why = cause === 'account'
      ? 'The account is out of credit or at its limit. Resume once it is topped up or has reset, or carry on with another model.'
      : 'This model is not available. Pick another model to carry on.'
    const select = others.length ? [selectRow({ customId: `${id(cause)}:pick`, placeholder: cause === 'account' ? 'Switch model' : 'Resume on another model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] : []
    const resume = cause === 'account' ? [buttonRow([button({ customId: id('account'), label: 'Resume', style: ButtonStyle.Success })])] : []
    if (resume.length + select.length === 0) return textOnly(`${failure.text}\n${asSubtext(why)}`)
    return { content: `${failure.text}\n${asSubtext(why)}`, components: [...resume, ...select] }
  }
  if (cause === 'login') {
    return { content: `${failure.text}\n${asSubtext('The login expired. Log in again, then resume.')}`, components: [buttonRow([button({ customId: id('login'), label: 'How to log in' }), button({ customId: id('network'), label: 'Resume', style: ButtonStyle.Success })])] }
  }
  if (cause === 'request' && !/prefill/i.test(failure.message)) return textOnly(failure.text)
  return { content: failure.text, components: [buttonRow([button({ customId: id(cause), label: 'Resume', style: ButtonStyle.Success })])] }
}

export function newWaiting({ error, at, until, attempt, model }: { error: StructuredError; at: number; until: number; attempt: number; model: ModelRef | null }): Waiting {
  const message = error.message.replace(/\s+/g, ' ').slice(0, 200)
  return {
    attempt: at.toString(36), cause: causeOf(error).cause, until, message: error.message, model: model ? `${model.providerID}/${model.id}` : null,
    // Discord timestamp markup: Discord and Vocorum both show it in the reader's time zone and keep "in 58 hours" current.
    text: asSubtext(`retrying <t:${Math.round(until / 1000)}:R>, <t:${Math.round(until / 1000)}:f> (attempt ${attempt}): ${message}`),
  }
}

// The waiting line: retry at once, carry on with another model, or log in first.
export function waitingMessage({ waiting, models, first = [] }: { waiting: Waiting; models: Readonly<Record<string, { name: string }>>; first?: readonly string[] }): UiMessage {
  const id = (cause: string) => `${RUN_RESUME_PREFIX}${waiting.attempt}:${cause}`
  const login = waiting.cause === 'login'
  const buttons = buttonRow([...(login ? [button({ customId: id('login'), label: 'How to log in' })] : []), button({ customId: id('wait'), label: 'Retry now', style: ButtonStyle.Success })])
  const others = resumeModels({ models, first, blocked: waiting.model })
  const content = `${waiting.text}\n${asSubtext(login ? 'The login is not valid. Log in again, then retry now.' : 'It retries by itself at that time. Retry now, or carry on with another model.')}`
  return { content, components: [buttons, ...(others.length ? [selectRow({ customId: `${id('wait')}:pick`, placeholder: 'Switch model', options: others.map(([ref, m]) => ({ label: m.name.slice(0, 100), value: ref })) })] : [])] }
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
