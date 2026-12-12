// Fork (mirror.ts): one choice per prompt across both chats of a session. When Discord and hub bots on one
// machine serve a session, each shows its own copy of a prompt (agent buttons, posts, ...) under one shared id.
// A click on either copy is one choice:
//
//   click ─▶ takeChoice ─┬─ Discord side: claim here, then tell the other chat (choice.claim) ─▶ its copy closes
//                         └─ hub side: ask the Discord side first (it decides), then claim here
//
// Each kind registers how a copy is claimed here (choiceKind): synchronously check and set its own record, so
// two clicks in one process cannot both win, and close its copy with the chosen line. A click on a copy already
// taken sends nothing.

import type { Bot } from './bot.ts'
import { askPeers, fanOutToPeers } from './mirror.ts'

export type ChoiceInput = { kind: string; id: string; label: string; sessionId?: string; user?: string }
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
  if (!bot.hubUrl) {
    const local = await claimHere(bot, input)
    if (local.chosen) fanOutToPeers(bot, 'choice.claim', input)
    return local
  }
  const answer = await askPeers<{ chosen?: unknown; label?: unknown }>(bot, 'choice.claim', input)
  const decided = typeof answer?.chosen === 'boolean' && typeof answer.label === 'string' ? { chosen: answer.chosen, label: answer.label } : null
  if (decided && !decided.chosen) {
    await claimHere(bot, { ...input, label: decided.label })
    return decided
  }
  return claimHere(bot, input)
}
