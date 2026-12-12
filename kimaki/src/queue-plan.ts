// OpenCode has cancel and enqueue, but no replace. Journal the complete input
// before cancel. On ambiguous responses consult both the inbox and history:
// delivery moves the SAME id from one to the other, cancellation does not.
import type { OpenCodeClient } from './opencode-server.ts'
import { oc, type Bot } from './bot.ts'
import { journal } from './delivery-store.ts'
import { OpenCodeError } from './errors.ts'
import { allMessages } from './session-events.ts'
import { hubSender } from './hub-sender.ts'

export type Submission = Parameters<OpenCodeClient['session']['prompt']>[0] & { id: string }
export type Source = Extract<Awaited<ReturnType<OpenCodeClient['session']['inbox']['list']>>[number], { type: 'user' }>
type Plan = { sessionID: string; replacements: { old: string; next?: Submission }[]; merge?: { id: string; sources: Source[] }; posting?: Submission[] }

async function present(bot: Bot, sessionID: string, ids: string[]) {
  const inbox = await oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
  if (inbox instanceof Error) return inbox
  const seen = new Set(inbox.map(i => i.id))
  if (ids.some(id => !seen.has(id))) {
    const history = await oc(bot, 'message.list', client => allMessages({client, sessionId:sessionID, type:'user'}))
    if (history instanceof Error) return history
    for (const message of history) seen.add(message.id)
  }
  return seen
}

async function apply(bot: Bot, plan: Plan, recovering: boolean) {
  const {sessionID, replacements, merge} = plan
  const db = journal(bot)
  const taken: string[] = []
  if (!plan.posting) {
    for (const {old} of replacements) {
      const result = await oc(bot, 'session.inbox.cancel', c => c.session.inbox.cancel({sessionID, inboxID: old}))
      if (result instanceof Error || recovering) {
        const inbox = await oc(bot, 'session.inbox.list', c => c.session.inbox.list({sessionID}))
        if (inbox instanceof Error) return inbox
        if (inbox.some(i => i.id === old)) return result ?? new OpenCodeError({operation:'cancel still pending'})
        const seen = await present(bot, sessionID, [old])
        if (seen instanceof Error) return seen
        if (seen.has(old)) continue
      }
      taken.push(old)
    }
    plan.posting = merge && taken.length
      ? [(await import('./prompt.ts')).mergedPrompt(sessionID, merge.id, merge.sources.filter(i => taken.includes(i.id)))]
      : replacements.flatMap(r => taken.includes(r.old) && r.next ? [r.next] : [])
    db.prepare('UPDATE plans SET plan=? WHERE session=?').run(JSON.stringify(plan), sessionID)
  }
  const existing = recovering ? await present(bot, sessionID, plan.posting.map(i => i.id)) : new Set<string>()
  if (existing instanceof Error) return existing
  for (const input of plan.posting) {
    if (existing.has(input.id)) continue
    const item = await oc(bot, 'session.prompt', c => c.session.prompt(input))
    if (item instanceof Error) return item
    if (item.id !== input.id) return new OpenCodeError({operation:'unexpected replacement id'})
  }
  db.prepare('DELETE FROM plans WHERE session=?').run(sessionID)
  return taken
}

const busy = new WeakMap<Bot, Set<string>>()
export async function resumePlan(bot: Bot, sessionID: string, plan?: Plan) {
  const running = busy.get(bot) ?? new Set<string>()
  busy.set(bot, running)
  if (running.has(sessionID)) return new OpenCodeError({operation:'queue replacement in progress'})
  running.add(sessionID)
  try {
    const db = journal(bot)
    if (plan) db.prepare('INSERT INTO plans VALUES(?,?)').run(sessionID, JSON.stringify(plan))
    const row = db.prepare('SELECT plan FROM plans WHERE session=?').get(sessionID)
    return row ? await apply(bot, plan ?? JSON.parse(String(row.plan)), !plan) : []
  } catch (cause) { return new OpenCodeError({operation:'recover queue replacement', cause}) }
  finally { running.delete(sessionID) }
}

function retry(bot: Bot, sessionID: string) {
  hubSender(bot).submit(`replace:${sessionID}`, {latest:true, delay:1000, send: async () => !((await resumePlan(bot, sessionID)) instanceof Error)})
}

export async function replaceQueued(bot: Bot, plan: Plan) {
  const result = await resumePlan(bot, plan.sessionID, plan)
  if (result instanceof Error) retry(bot, plan.sessionID)
  return result
}

export function recoverQueue(bot: Bot) {
  for (const row of journal(bot).prepare('SELECT session FROM plans').all()) retry(bot, String(row.session))
}
