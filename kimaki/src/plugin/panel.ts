// Only a root thread marker supplies the destination. No auth, path to a data
// directory, version, session or thread ID is accepted from the tool input.
import type { Plugin } from '@opencode/plugin'
import fs from 'node:fs/promises'
import path from 'node:path'

export function panelAddress(session: { parentID?: string | null; metadata?: { readonly [key: string]: unknown } } | null) {
  const m = session?.metadata?.['kimaki']
  if (session?.parentID || !m || typeof m !== 'object' || Array.isArray(m)) return null
  const { threadId, channelId, dataDir, lockPort } = Object.fromEntries(Object.entries(m)) as Record<string, unknown>
  if (typeof threadId !== 'string' || !threadId || typeof channelId !== 'string' || !channelId || channelId === threadId || typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || typeof lockPort !== 'number' || !Number.isInteger(lockPort) || lockPort < 1 || lockPort > 65535) return null
  return { dataDir, lockPort }
}

export async function registerPanel(ctx: Plugin.Context) {
  await ctx.tool.transform(editor => editor.add({
    name: 'kimaki_panel', options: { codemode: false },
    description: 'Explicitly publish a public Workspace Board to this thread on both transports. Provide markdown to set it once, a project-relative .md file to bind, or clear:true to remove it. Only opt in to todos if the root task list is public.',
    input: { type: 'object', required: ['slot'], additionalProperties: false, properties: {
      slot: { type: 'string', enum: ['board'] }, title: { type: 'string' }, markdown: { type: 'string' }, file: { type: 'string' }, clear: { type: 'boolean' }, todos: { type: 'boolean' },
    } },
    async execute(value, { sessionID, signal }) {
      const dest = panelAddress(await ctx.session.get({ sessionID }).catch(() => null))
      if (!dest) return { content: 'Use the owning root Kimaki session thread.' }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { content: 'Pass a Board document, file or clear:true.' }
      const { clear, ...args } = Object.fromEntries(Object.entries(value)) as Record<string, unknown>
      if ((clear !== undefined && typeof clear !== 'boolean') || Object.keys(args).some(k => !['slot', 'title', 'file', 'markdown', 'todos'].includes(k))) return { content: 'Invalid Board input.' }
      const op = clear ? 'clear' : args['file'] === undefined ? 'set' : 'bind'
      const token = await fs.readFile(path.join(dest.dataDir, 'lock-token'), 'utf8').catch(() => null)
      if (!token) return { content: 'The owning Kimaki is unavailable. Retry later.' }
      const res = await fetch(`http://127.0.0.1:${dest.lockPort}/kimaki/panel`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
        headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...args, op, sessionId: sessionID, callerSessionId: sessionID }),
      }).catch(() => null)
      const receipt = await res?.json().catch(() => null)
      if (!receipt || typeof receipt !== 'object') return { content: 'Board publication not confirmed. Retry the same call.' }
      if (!res?.ok || !('v' in receipt) || typeof receipt.v !== 'number') return { content: 'error' in receipt && typeof receipt.error === 'string' ? receipt.error : 'Board publication not confirmed. Retry the same call.' }
      return { content: `Board v${receipt.v}${op === 'clear' ? ' cleared' : ' published'}.${'peersPending' in receipt && receipt.peersPending ? ' Peer copy pending; retry the same call.' : ''}` }
    },
  }))
}
