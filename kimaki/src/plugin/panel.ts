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
    description: [
      'Explicitly publish a public Workspace Board to this thread on both transports. Provide markdown to set it once, a project-relative .md file to bind, or clear:true to remove it. Only opt in to todos if the root task list is public (they then show as a steps block under ## Steps). Add changes:true only if the project\'s uncommitted changes may be public: Kimaki then keeps a files block and up to three small diff blocks under ## Changes. Add tests:true to show the result of the last test command (Vitest, Jest, Bun, pytest, cargo, go -v, TAP) as a tests block under ## Tests.',
      'Besides Markdown, the Board can hold typed blocks that Vocorum draws as components: a fence whose opening line is exactly ```board:<kind> and whose body is one strict JSON object (no comments, no unknown fields). Every block takes optional id (1-32 of A-Z a-z 0-9 - _, unique, stable across versions) and redacted:true. Kinds:',
      'step {label, state?: pending|running|done|failed|skipped, tool?, started?, ended?, detail?}; steps {items:[{label, tool?, outcome?, started?, ended?, active?}]} (max 40, one active); status {items:[{label, value, tone?: ok|warn|bad|info|muted}]} (max 12); progress {items:[{label, value, max, detail?}]} (max 6);',
      'files {items:[{path, change?: A|M|D|R, from?, add?, del?}]} (max 60); diff {path, patch? | add?/del? | file?, summary?} (patch max 12000 chars, 400 lines); tests {passed, failed, skipped?, ms?, command?, failures?:[{name, message?}], file?};',
      'table {columns, rows} (max 8 columns, 100 rows; cells text, number or null); chart {type?: bar|line, series:[{name, values}], labels?, unit?} (max 3 series, 2-60 values); image {file, alt, caption?}; preview {title, url? (https), shots?, note?}; log {lines, title?, total?, file?} (max 200 lines); actions {prompt?, options:[{id, label, send, style?}]} (give the block an id: a click sends that option\'s send text as the person\'s next message, once per version; Discord shows the same buttons); requests {items:[{id, at, words, message?, asks:[{id, text, state: open|doing|done|waiting-you|waiting-agent|not-doing, note?}]}]} (the person\'s asks: max 40 items, 12 asks each, words max 200, note max 160 and required on the two waiting states; message is the id of their message in this thread).',
      'Times are ISO 8601 with a zone. file, shots and image.file name an attachment already in this thread (no paths or URLs): upload a long diff, log or screenshot first and reference it, with only a summary or the last lines in the block. The whole Board must stay under 1 MiB, and one block under 256 KiB; at most 200 typed blocks are drawn.',
      'A step block with id "now" is kept live on Vocorum with your current tool between publishes. Pass open:true only when the person must look now (a choice or a finished result): their desktop Vocorum opens the Board for that version.',
      'A block that does not validate is shown as its text, and the reply lists why so you can fix it. A secret inside a block is replaced by [redacted]. Publish at most every 10 seconds; Discord readers see the same file as text.',
    ].join(' '),
    input: { type: 'object', required: ['slot'], additionalProperties: false, properties: {
      slot: { type: 'string', enum: ['board'] }, title: { type: 'string' }, markdown: { type: 'string' }, file: { type: 'string' }, clear: { type: 'boolean' }, todos: { type: 'boolean' }, changes: { type: 'boolean' }, tests: { type: 'boolean' }, open: { type: 'boolean' },
    } },
    async execute(value, { sessionID, signal }) {
      const dest = panelAddress(await ctx.session.get({ sessionID }).catch(() => null))
      if (!dest) return { content: 'Use the owning root Kimaki session thread.' }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { content: 'Pass a Board document, file or clear:true.' }
      const { clear, ...args } = Object.fromEntries(Object.entries(value)) as Record<string, unknown>
      if ((clear !== undefined && typeof clear !== 'boolean') || Object.keys(args).some(k => !['slot', 'title', 'file', 'markdown', 'todos', 'changes', 'tests', 'open'].includes(k))) return { content: 'Invalid Board input.' }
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
      const notes = 'notes' in receipt && Array.isArray(receipt.notes) ? receipt.notes.filter((n): n is string => typeof n === 'string') : []
      return { content: `Board v${receipt.v}${op === 'clear' ? ' cleared' : ' published'}.${'peersPending' in receipt && receipt.peersPending ? ' Peer copy pending; retry the same call.' : ''}${notes.length ? `\n${notes.join('\n')}` : ''}` }
    },
  }))
}
