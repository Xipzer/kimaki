// Fork: `kimaki workspace put|show|close <id> [file]` (workspace-items.ts), for scripts and agents' shells.
import type { Goke } from 'goke'
import { callBot } from '../lock-server.ts'
import { DATA_DIR_HELP, SESSION_HELP, dataDirOrDefault, fail, targetOrEnv } from './shared.ts'

export function registerWorkspaceCommand(cli: Goke) {
  cli.command('workspace <op> <id> [file]', 'Publish a page or document beside a session thread (put), ask the reader to look (show), or remove it (close)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--title <title>', 'Title shown for the item (kept from the last version when left out)')
    .option('--kind <kind>', 'html (one self-contained page) or doc; taken from the file name when left out')
    .option('--show', 'With put: also ask the reader to look. It never opens anything by itself')
    .option('--bind', 'With put: publish the file again after each save (ten quiet seconds). --unbind stops it')
    .option('--unbind', 'With put: stop publishing on save')
    .action(async (operation, id, file, options) => {
      if (operation !== 'put' && operation !== 'show' && operation !== 'close') fail(new Error('Use workspace put|show|close.'))
      if (operation === 'put' && !file) fail(new Error('workspace put needs the file.'))
      if (options.kind !== undefined && options.kind !== 'html' && options.kind !== 'doc') fail(new Error('--kind is html or doc.'))
      const target = targetOrEnv(options.session)
      if (!target.threadId && !target.sessionId) fail(new Error('Pass --session <root session or thread> outside an agent shell.'))
      const input = {
        ...target,
        callerSessionId: process.env['OPENCODE_SESSION_ID'] || undefined,
        op: operation as 'put' | 'show' | 'close',
        id: String(id),
        ...(operation !== 'close' && { ...(file && { file: String(file) }), ...(options.title && { title: String(options.title) }), ...(options.kind && { kind: options.kind as 'html' | 'doc' }), ...(options.show && { show: true }), ...(operation === 'put' && (options.bind || options.unbind) && { bind: !options.unbind }) }),
      }
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'workspace', input })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${JSON.stringify(result.data)}\n`)
    })
}
