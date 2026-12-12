// Fork (mirror.ts): one choice per prompt across both chats of a session. When Discord and hub bots on one
// machine serve a session, each shows its own copy of a prompt (agent buttons, posts, ...) under one shared id.
// A click on either copy is one choice:
//
//   click -> unique shared receipt -> claim here -> notify the other copy to close
//
// Each kind registers how a copy is claimed here (choiceKind): synchronously check and set its own record, so
// two clicks in one process cannot both win, and close its copy with the chosen line. A click on a copy already
// taken sends nothing.

import type { Bot } from './bot.ts'
import path from 'node:path'
import { fanOutToPeers } from './mirror.ts'
import { action, journal, closeJournal } from './delivery-store.ts'

export type ChoiceInput = { kind: string; id: string; label: string; sessionId?: string; user?: string; paths?:string[] }
export type Claim = { chosen: boolean; label: string }
type ClaimHere = (bot: Bot, input: ChoiceInput) => Claim | Promise<Claim>

const kinds = new Map<string, ClaimHere>()

export function choiceKind(kind: string, claimHere: ClaimHere) {
  kinds.set(kind, claimHere)
}

// The lock route `choice.claim` (the other chat's bot asking, or telling, this one).
export async function claimHere(bot: Bot, input: ChoiceInput): Promise<Claim> {
  const claim = kinds.get(input.kind)
  if (!claim) return { chosen: true, label: input.label }
  return claim(bot, input)
}

export async function takeChoice(bot: Bot, input: ChoiceInput): Promise<Claim> {
  if (bot.peerDataDirs.length === 0) return claimHere(bot, input)
  // Both bots on this machine have the same pair of directories. The lock
  // endpoint can be offline or lose its answer; use it only to close the UI.
  const owner = { dataDir: [bot.dataDir,...bot.peerDataDirs].map(dir=>path.resolve(dir)).sort()[0]! }
  const key = JSON.stringify(['choice',input.kind,input.id])
  let chosen: boolean
  let label: string
  try {
    chosen = journal(owner).prepare('INSERT OR IGNORE INTO actions VALUES(?,?)').run(key,JSON.stringify(input.label)).changes === 1
    label = chosen ? input.label : action<string>(owner,key)!
  } finally { closeJournal(owner) }
  const local = await claimHere(bot,{...input,label})
  if (chosen && local.chosen) fanOutToPeers(bot,'choice.claim',input)
  return { chosen:chosen && local.chosen,label:local.label }
}
