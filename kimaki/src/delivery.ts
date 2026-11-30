// Fork: the send choice a Vocorum hub hands the bot beside a message's content.
//
//   MESSAGE_CREATE { id, content, delivery: "queue" | "fork" }  (raw gateway packet)
//     ─▶ remembered by message id (discord.js drops unknown fields)
//     ─▶ ingress: the parsed route becomes queue (after the run) or btw (a fork thread)
//
// Absent means today's interrupt. Discord never sends the field, so nothing changes there.

import { Events, type Client } from 'discord.js'

import type { Route } from './routes.ts'

export type Delivery = 'queue' | 'fork'

const KEEP = 1000

export function createDeliveries() {
  const byMessage = new Map<string, Delivery>()
  return {
    watch(discord: Pick<Client, 'on' | 'off'>) {
      const onRaw = (packet: { t?: unknown; d?: unknown }) => {
        if (packet.t !== 'MESSAGE_CREATE' || !packet.d || typeof packet.d !== 'object') return
        const { id, delivery } = packet.d as { id?: unknown; delivery?: unknown }
        if (typeof id !== 'string' || (delivery !== 'queue' && delivery !== 'fork')) return
        byMessage.set(id, delivery)
        if (byMessage.size > KEEP) byMessage.delete(byMessage.keys().next().value!)
      }
      discord.on(Events.Raw, onRaw)
      return () => void discord.off(Events.Raw, onRaw)
    },
    of(messageId: string): Delivery | undefined {
      return byMessage.get(messageId)
    },
  }
}

// The choice is made in the app, so it wins over a typed suffix. Only a prompt or a command
// can wait; shell and skill routes keep their own behaviour.
export function withDelivery(route: Route, delivery: Delivery | undefined): Route {
  if (!delivery) return route
  if (route.kind === 'command') return delivery === 'queue' ? { ...route, queue: true } : route
  if (route.kind === 'steer' || route.kind === 'queue' || route.kind === 'btw') {
    return { ...route, kind: delivery === 'queue' ? 'queue' : 'btw' }
  }
  return route
}
