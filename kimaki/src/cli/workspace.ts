// Fork: `kimaki workspace put|site|show|close <id> [file]` and `kimaki workspace list` (workspace-items.ts), for scripts and agents' shells.
import type { Goke } from 'goke'
import { callBot } from '../lock-server.ts'
import { DATA_DIR_HELP, SESSION_HELP, dataDirOrDefault, fail, targetOrEnv } from './shared.ts'

export function registerWorkspaceCommand(cli: Goke) {
  cli.command('workspace <op> [id] [file]', 'Publish a page or document beside a session thread (put), a live web app of this machine (site), ask the reader to look (show), remove it (close), or list what this machine published (list)')
    .option('--data-dir <path>', DATA_DIR_HELP)
    .option('-s, --session <id>', SESSION_HELP)
    .option('--title <title>', 'Title shown for the item (kept from the last version when left out)')
    .option('--kind <kind>', 'html (one self-contained page), doc or decisions (a questionnaire .json); taken from the file when left out')
    .option('--show', 'With put: also ask the reader to look. It never opens anything by itself')
    .option('--port <port>', 'site: the port the web app listens on, on this machine')
    .option('--path <path>', 'site: the path to open first (default /)')
    .option('--bind', 'With put: publish the file again after each save (ten quiet seconds). --unbind stops it')
    .option('--unbind', 'With put: stop publishing on save')
    .action(async (operation, id, file, options) => {
      if (operation === 'list') {
        const listed = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'workspace.list', input: {} })
        if (listed instanceof Error) fail(listed)
        process.stdout.write(`${JSON.stringify(listed.data)}\n`)
        return
      }
      if (operation !== 'put' && operation !== 'show' && operation !== 'close' && operation !== 'site') fail(new Error('Use workspace put|site|show|close|list.'))
      if (!id) fail(new Error(`workspace ${operation} needs the item id.`))
      const port = options.port === undefined ? undefined : Number(options.port)
      if (operation === 'site' && !(Number.isInteger(port) && port! > 0 && port! < 65536)) fail(new Error('workspace site needs --port <1-65535>.'))
      if (operation !== 'site' && (options.port !== undefined || options.path !== undefined)) fail(new Error('--port and --path go with workspace site.'))
      if (operation === 'put' && !file) fail(new Error('workspace put needs the file.'))
      if (options.kind !== undefined && options.kind !== 'html' && options.kind !== 'doc' && options.kind !== 'decisions') fail(new Error('--kind is html, doc or decisions.'))
      const target = targetOrEnv(options.session)
      if (!target.threadId && !target.sessionId) fail(new Error('Pass --session <root session or thread> outside an agent shell.'))
      const input = {
        ...target,
        callerSessionId: process.env['OPENCODE_SESSION_ID'] || undefined,
        op: operation as 'put' | 'show' | 'close' | 'site',
        id: String(id),
        ...(operation === 'site' && { port: port!, ...(options.path && { path: String(options.path) }) }),
        ...(operation !== 'close' && { ...(file && operation !== 'site' && { file: String(file) }), ...(options.title && { title: String(options.title) }), ...(options.kind && { kind: options.kind as 'html' | 'doc' }), ...(options.show && { show: true }), ...(operation === 'put' && (options.bind || options.unbind) && { bind: !options.unbind }) }),
      }
      const result = await callBot({ dataDir: dataDirOrDefault(options.dataDir), route: 'workspace', input })
      if (result instanceof Error) fail(result)
      process.stdout.write(`${JSON.stringify(result.data)}\n`)
    })
}
